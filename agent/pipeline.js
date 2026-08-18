/**
 * agent/pipeline.js  (v2)
 * ══════════════════════════════════════════════════════════════════
 *  质量升级版 Agent 流水线
 *
 *  与 v1 的差异：
 *    - P0-1 所有 LLM 调用走 services/llm-client（重试/熔断/trace/token）
 *    - P0-2 execute 步骤支持流式（socket 发 agent_delta）
 *    - P0-3 review 按需触发；summary 异步更新
 *    - P0-4 输出用 services/text-cleaner，不再一刀切删括号
 *    - P0-5 感知走 agent/perceive（few-shot + heuristic 兜底）
 *    - P1-4 review 携带 RAG/工具证据，grounding=false 强制触发 refine
 *    - P1-5 workflow 多维路由（在 workflows/index.js）
 *
 *  Note: P1-2 (function calling) 与 P1-3 (工具结果 & 缓存) 会在 tools 层完成，
 *        此文件里 execute 步骤已经预留了兼容接口。
 * ══════════════════════════════════════════════════════════════════
 */

const config    = require('../config');
const { chat, chatStream, safeParseJSON }  = require('../services/llm-client');
const { logger, newTraceId }                = require('../services/logger');
const { cleanReply }                        = require('../services/text-cleaner');
const { perceive }                          = require('./perceive');
const { retrieve, formatForPrompt }         = require('../knowledge');
const { applySkills, postprocessReply }     = require('../skills');
const { TOOLS, executeTool, getEnabledToolsDesc, getToolsSchema, formatToolResult } = require('../tools');
const { selectWorkflow }                    = require('../workflows');
const { isCapabilityQuestion, buildCapabilityResponse } = require('../config/capabilities');
const Harness                               = require('../services/harness');
const { evaluateAnswerQuality }             = require('../services/answer-quality');
const { handleError }                       = require('../services/error-service');

// ──────────────────────────────────────────────────────────────────
//  主入口
// ──────────────────────────────────────────────────────────────────
async function runAgent({ socket, message, history, summary, identity }) {
  const traceId = newTraceId();
  const log = logger.child({ traceId });
  log.info('agent.start', { msgLen: message?.length || 0, identity, historyLen: history?.length || 0 });

  const safeSocket = socket && typeof socket.emit === 'function' ? socket : { emit: () => {} };
  const emit = (step, status, label, data) =>
    safeSocket.emit('agent_step', { step, status, label, data: sanitizePublicData(data), traceId });
  const emitDecision = (phase, data = {}) =>
    safeSocket.emit('decision_update', { phase, traceId, ...sanitizePublicData(data) });
  history = Array.isArray(history) ? history : [];

  // ═════════ STEP 1 · PERCEIVE（多场景意图，纯启发式、低延迟）═════════
  emit('perceive', 'running', '正在理解经营需求...');
  const perceiveStarted = Date.now();
  const perception = await perceive({ message, summary, history, identity, traceId, log });
  log.info('perceive.done', { duration: Date.now() - perceiveStarted, scenario: perception.scenario, priceBand: perception.priceBand, source: perception._source });
  emit('perceive', 'done', `场景:${perception.scenario}${perception.priceBand ? ` · 价位:${perception.priceBand.min}-${perception.priceBand.max}` : ''}`);
  emitDecision('perception', { perception: publicPerception(perception), memorySummary: summarizeMemory(summary) });

  // 能力问答 → 直接读能力注册表，不走自由生成、不编造未接入能力
  if (perception.scenario === '功能与能力' || isCapabilityQuestion(message)) {
    const response = buildCapabilityResponse();
    emit('conclude', 'done', '已依据能力注册表说明范围与边界');
    emitDecision('conclusion', { label: '能力边界已核验，可直接查看结论' });
    return {
      success: true, response, perception: publicPerception(perception),
      plan: { strategy: '能力说明', tools_to_use: [] }, review: { score: 10, skipped: true },
      harness: { score: 10, passed: true, mode: 'registry' }, requiresHumanConfirmation: false,
      workflow: { name: 'capability_registry', label: '能力说明', reason: '能力问答快速通道' },
      traceId, updateSummary: async () => summary,
    };
  }

  // 选品缺价格带 → 返回可点选澄清卡（仅此一处澄清，其他场景不反问）
  if (perception.clarify) {
    const response = perception.clarify.question;
    emit('conclude', 'done', '需要价位段以精准选品');
    emitDecision('conclusion', { label: '信息不足，请先补充目标价位段' });
    return {
      success: true, response, perception: publicPerception(perception),
      clarify: perception.clarify,
      plan: { strategy: '澄清价位段', tools_to_use: [] }, review: { score: 10, skipped: true },
      harness: { score: 10, passed: true, mode: 'clarify' }, requiresHumanConfirmation: false,
      workflow: { name: 'product_selection_flow', label: '新品选品流程', reason: '价格带澄清' },
      traceId, updateSummary: async () => summary,
    };
  }

  // 状态
  let plan       = null;
  let response   = '';
  let review     = null;
  let refined    = false;
  let toolResults = '';
  let ragContext  = '';
  let toolsUsed   = [];

  try {

    // 感知已完成，推送画像给前端
    safeSocket.emit('agent_meta', {
      traceId,
      perception: publicPerception(perception),
      memory: { summary: summarizeMemory(summary), available: !!summary },
    });
    // 显式记忆步骤事件：前端据真实事件逐步点亮，不再由 perception 偷带完成
    emitDecision('memory', {
      available: !!summary,
      summary: summarizeMemory(summary),
      label: summary ? '已命中商家画像 + 会话记忆' : '已读取商家画像与长期偏好',
    });

    // ═════════ WORKFLOW 路由 (P1-5) ═════════
    const { workflow, reason: wfReason } = selectWorkflow(perception);
    const steps = workflow.steps;
    log.info('workflow.select', { name: workflow.name, reason: wfReason, steps });
    emitDecision('route', { route: { name: workflow.name, label: workflow.label, reason: wfReason, steps } });

    // ═════════ STEP 2 · PLAN ═════════
    if (steps.includes('plan')) {
      emit('plan', 'running', `工作流[${workflow.label}] 正在制定回复策略...`);
      const planStarted = Date.now();

      const planPrompt = `你是回复策略规划专家。根据用户分析结果制定最优回复策略，输出严格 JSON（不要多余文字）。

感知结果：${JSON.stringify(perception)}
用户核心意图：${(perception.key_intents || []).join('；') || '未识别'}
用户诉求摘要：${perception.summary || '(无)'}
已激活工作流：${workflow.name}（${workflow.description}）

可用工具：
${getEnabledToolsDesc()}

工具选择规则：
- 新品选品 → 优先 get_merchant_profile、get_business_metrics、get_platform_trends、search_product_pool；候选明确后用 check_product_risk，涉及备货再用 estimate_stock_plan
- 经营诊断 → get_business_metrics，必要时结合 get_merchant_profile
- 活动备货 → get_business_metrics；仅在有明确 productId 和 targetDays 时使用 estimate_stock_plan
- 风险合规 → 有明确 productId 时使用 check_product_risk
- 功能引导/通用问答 → 没有数据需求时工具列表留空
- 只能选择上方真实存在的工具；缺少必填参数时不要臆造参数，先标记 missingInfo

输出 JSON：
{
  "tone": "语气（如：热情关切/专业冷静/共情安慰）",
  "strategy": "回复策略一句话",
  "tools_to_use": ["工具名"],
  "key_points": ["回复必须涵盖的要点"],
  "length": "short|medium|long"
}`;

      try {
        const { content } = await chat({
          step: 'plan',
          messages: [{ role: 'user', content: planPrompt }],
          temperature: 0.2,
          traceId, log,
        });
        plan = safeParseJSON(content, null) || heuristicPlan(perception);
      } catch (err) {
        log.warn('plan.llm_fail', { msg: err.message?.slice(0, 200) });
        plan = heuristicPlan(perception);
      }
      log.info('plan.done', { duration: Date.now() - planStarted, tools: plan.tools_to_use, length: plan.length });
      emit('plan', 'done', `策略:${plan.strategy || '标准回复'} · 语气:${plan.tone || '专业'}`);
    } else {
      plan = heuristicPlan(perception);
    }
    plan = normalizePlan(plan, perception);
    emitDecision('plan', { plan: publicPlan(plan), missingInfo: perception.missingInfo || [] });

    // ═════════ STEP 3 · EXECUTE (P0-2 流式) ═════════
    emit('execute', 'running', '并行执行 RAG 检索和工具调用...');
    const executeStarted = Date.now();

    // ── 3a. 工具白名单 + 场景安全网（兼容并行重构后的六工具）
    const enabledNames = new Set(TOOLS.filter(tool => tool.enabled).map(tool => tool.name));
    let toolsToUse = (Array.isArray(plan?.tools_to_use) ? plan.tools_to_use : []).filter(name => enabledNames.has(name));
    for (const name of defaultToolsFor(perception, message)) {
      if (enabledNames.has(name) && !toolsToUse.includes(name)) toolsToUse.push(name);
    }
    toolsToUse = [...new Set(toolsToUse)];
    const requestedTools = toolsToUse.map(name => TOOLS.find(tool => tool.name === name)).filter(Boolean);
    const toolPolicy = Harness.enforceToolPolicy({ perception, tools: requestedTools, humanConfirmed: false });
    toolsToUse = toolPolicy.allowed.map(tool => tool.name);
    const requiresHumanConfirmation = toolPolicy.requiresHumanConfirmation;
    emitDecision('tools', {
      tools: toolsToUse.map(name => ({ name, status: 'selected' })),
      blockedTools: toolPolicy.blocked.map(tool => ({ name: tool.name, reason: 'high_risk_requires_human_confirmation' })),
      requiresHumanConfirmation,
    });

    // ── 3b. 并行：RAG + Tools
    const ragPromise = (async () => {
      if (!config.rag.enabled) return { hitCount: 0 };
      // 用 message 主导 + key_intents 补充；不再拼接整个 summary（避免污染）
      const query = [message, ...(perception.key_intents || [])].join(' ').trim();
      try {
        const chunks = retrieve(query, config.rag.topK, config.rag.minScore);
        if (chunks?.length) ragContext = formatForPrompt(chunks);
        log.info('rag.done', { hitCount: chunks?.length || 0, query: query.slice(0, 80) });
        return { hitCount: chunks?.length || 0 };
      } catch (err) {
        log.warn('rag.fail', { msg: err.message?.slice(0, 200) });
        return { hitCount: 0 };
      }
    })();

    // P1-2: 工具参数由 LLM function calling 提供（比 heuristic 精准）
    //   - 用 plan.tools_to_use 限定候选（LLM 无法凭空跑其他工具）
    //   - tool_choice='auto'，temp=0，max_tokens=300（只是抽参数，不生成正文）
    //   - 抽参失败 → 降级 heuristic（保证不中断）
    const toolCallsPromise = (async () => {
      if (!toolsToUse.length) return [];
      const allSchema = getToolsSchema();
      const selectedSchema = allSchema.filter(s => toolsToUse.includes(s.function.name));
      if (!selectedSchema.length) return [];

      try {
        const argsMsg = [
          { role: 'system', content:
              `你的唯一任务是根据用户消息，为下列工具生成合适的调用参数（可选择多个工具）。
用户消息：${message}
感知信息：${JSON.stringify({ scenario: perception.scenario, category: perception.category, goal: perception.goal, constraints: perception.constraints, missingInfo: perception.missingInfo })}
规则：
- 只从下列工具中选择需要调用的
- 参数值必须严格符合 schema，不得虚构 productId、品类、目标天数或阈值
- 缺少 schema 必填参数时不调用该工具
- 无参数工具传空对象；筛选参数只填写用户明确给出或感知结果中明确存在的值` },
          { role: 'user', content: message },
        ];
        const { toolCalls } = await chat({
          step: 'plan',
          messages: argsMsg,
          tools: selectedSchema,
          tool_choice: 'auto',
          temperature: 0,
          maxTokens: 400,
          traceId, log,
        });
        // 解析 tool_calls
        const parsed = (toolCalls || []).map(tc => {
          let args = {};
          try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}
          return { name: tc.function?.name, args };
        }).filter(x => x.name && toolsToUse.includes(x.name));
        log.info('tool.args_extracted', { count: parsed.length, tools: parsed.map(x => x.name) });
        // 某些模型在 tool_choice=auto 时会返回空调用；对已由场景确定的工具稳定降级启发式抽参。
        return parsed.length ? parsed : toolsToUse.map(name => ({ name, args: extractToolArgs(name, message, perception) }));
      } catch (err) {
        log.warn('tool.args_llm_fail_use_heuristic', { msg: err.message?.slice(0, 200) });
        // 降级：用 heuristic
        return toolsToUse.map(name => ({ name, args: extractToolArgs(name, message, perception) }));
      }
    })();

    const [ragResult, toolCallSpecs] = await Promise.all([ragPromise, toolCallsPromise]);

    // 执行工具
    const toolResArr = await Promise.all(
      toolCallSpecs.map(async ({ name, args }) => {
        try {
          const result = await executeTool(name, args);
          log.info('tool.ok', { toolName: name, args: shortJson(args), summary: summarizeTool(name, result) });
          return { toolName: name, success: !result?.error, result, args, ...(result?.error ? { error: result.error } : {}) };
        } catch (err) {
          log.warn('tool.fail', { toolName: name, msg: err.message?.slice(0, 200) });
          return { toolName: name, success: false, error: err.message };
        }
      })
    );
    toolsUsed = toolResArr;
    emitDecision('tool_results', {
      tools: toolResArr.map(item => ({ name: item.toolName, success: item.success, summary: summarizeTool(item.toolName, item.result) })),
    });

    if (ragResult.hitCount) emit('execute', 'running', `知识库命中 ${ragResult.hitCount} 条`);
    else if (config.rag.enabled) emit('execute', 'running', '知识库无匹配');

    if (toolsToUse.length) {
      const toolSummary = toolResArr.map(({ toolName, success, result, error }) => {
        if (!success) return `${toolName}❌`;
        if (toolName === 'web_search') {
          if (result?.error) return `${toolName}❌`;
          return `${toolName}✓${result?.engine || ''} ${result?.count || 0}条`;
        }
        return `${toolName}✓`;
      }).join(' | ');
      emit('execute', 'running', `工具：${toolSummary}`);

      // ── 3c. 工具结果结构化拼接（P1-3：用 formatToolResult 生成 markdown 友好格式）
      for (const { toolName, success, result, error } of toolResArr) {
        if (success) toolResults += `\n\n${formatToolResult(toolName, result)}`;
        else         toolResults += `\n\n[工具 ${toolName} 失败] ${error}`;
      }
    }

    // ── 3d. Skill 注入
    const skillCtx = { perception, plan, identity, message };
    const { systemAppend, triggeredSkills } = await applySkills(skillCtx);
    if (triggeredSkills.length) emit('execute', 'running', `已激活技能: ${triggeredSkills.join(', ')}`);

    // ── 3e. 构建 system prompt
    const systemPrompt = buildExecuteSystem({
      workflowSystemPrompt: workflow.systemPrompt + (systemAppend || ''),
      summary,
      perception,
      ragContext,
      toolResults,
      hasWebSearch: false,
      requiresHumanConfirmation,
    });

    const executeMessages = [
      { role: 'system', content: systemPrompt },
      ...history.slice(-10),
      { role: 'user', content: message },
    ];

    // ── 3f. 生成回复
    //   config.agent.streaming=false（默认）：非流式，等完整回复 → 经质检/改写后一次性下发，
    //     避免"先流式吐草稿、质检又改写"造成的撕裂感（用户反馈）。
    //   =true：流式，边生成边 emit agent_delta（体验更快，但与 refine 冲突时会替换）。
    let firstDeltaAt = 0;
    if (config.agent.streaming) {
      let streamedContent = '';
      try {
        const streamRes = await chatStream({
          step: 'execute',
          messages: executeMessages,
          onDelta: (delta) => {
            if (!firstDeltaAt) firstDeltaAt = Date.now();
            streamedContent += delta;
            safeSocket.emit('agent_delta', { delta, traceId });
          },
          traceId, log,
        });
        response = streamRes.content || streamedContent;
      } catch (err) {
        log.warn('execute.stream_fail_fallback_nonstream', { msg: err.message?.slice(0, 200) });
        const nonStream = await chat({ step: 'execute', messages: executeMessages, traceId, log });
        response = nonStream.content;
      }
    } else {
      const res = await chat({ step: 'execute', messages: executeMessages, traceId, log });
      response = res.content;
    }

    // ── 3g. 输出清洗 + skills 后处理 + 结构化推荐提取
    response = cleanReply(response);
    response = await postprocessReply(response, skillCtx);
    const recommendationPayload = buildRecommendationPayload({ perception, response, toolsUsed });
    if (recommendationPayload) response = stripRecommendationJSON(response);

    const execDuration = Date.now() - executeStarted;
    log.info('execute.done', {
      duration: execDuration,
      firstDeltaMs: firstDeltaAt ? firstDeltaAt - executeStarted : null,
      outLen: response.length,
      tools: toolsUsed.map(t => `${t.toolName}${t.success ? '' : '!'}`).join(','),
    });
    emit('execute', 'done', `回复已生成 (${response.length}字, ${execDuration}ms)`);

    // ═════════ HARNESS · 硬规则与证据覆盖 ═════════
    emit('harness', 'running', '正在执行安全规则与证据覆盖检查...');
    const evidence = collectEvidence(toolsUsed, ragContext);
    const harnessResult = await Harness.judge({
      perception, response, recommendationPayload, evidence, requiresHumanConfirmation,
    });
    emit('harness', 'done', `规则质检 ${harnessResult.score}/10${harnessResult.passed ? ' · 通过' : ' · 需复核'}${requiresHumanConfirmation ? ' · 需人工确认' : ''}`);
    emitDecision('harness', { harness: harnessResult, requiresHumanConfirmation });

    // ═════════ STEP 4 · REVIEW ═════════
    // 有结构化推荐卡（数据来自工具/候选池，已可溯源）→ 跳过 LLM 质检，避免对"一句话开场白"误判 grounding 并触发多余 refine。
    // 选品卡片场景的主体内容是结构化 recommendationPayload，已由 Harness/三维规则校验；
    // 不再交给 LLM review/refine 改写正文，避免把一句话开场白重新扩成长文。
    const shouldReview = !recommendationPayload && decideShouldReview({
      perception, response, workflow, toolsUsed, ragHit: ragResult.hitCount > 0,
    });

    if (shouldReview) {
      emit('review', 'running', '正在质检...');
      const reviewStarted = Date.now();
      review = await runReview({
        message, perception, response, ragContext, toolResults, traceId, log,
      });
      log.info('review.done', {
        duration: Date.now() - reviewStarted,
        score: review.score, grounding: review.grounding, issues: review.issues?.length || 0,
      });
      emit('review', 'done', `评分 ${review.score}/10${review.grounding === false ? ' · ⚠证据不足' : ''}`);
    } else {
      log.info('review.skipped', { reason: 'simple_case' });
      review = { score: 8, skipped: true, issues: [], suggestion: '' };
    }

    // ═════════ STEP 5 · CONCLUDE ═════════
    // 三维守门：准确性、可操作性、真人顾问语气任一不达标都触发精修，即使综合分合格。
    const qualityGateFail = !review.skipped && (
      Number(review.accuracy) < 7 ||
      Number(review.operability) < 6 ||
      Number(review.consultant_tone) < 6
    );
    const needRefine =
      !review.skipped && (
        review.score < config.agent.reviewScoreThreshold ||
        review.grounding === false ||
        qualityGateFail
      );

    if (needRefine) {
      emit('conclude', 'running', `正在优化回复...`);
      const refineStarted = Date.now();
      const refinedText = await runRefine({
        message, perception, originalResponse: response, review,
        ragContext, toolResults, traceId, log,
      });
      const cleanedRefine = cleanReply(refinedText);

      // 拒答守卫：优化后变成"无法回答"而原回复不是 → 判定改坏，回退原答案
      if (isRefusal(cleanedRefine) && !isRefusal(response)) {
        log.warn('refine.refusal_guard_revert', {
          origLen: response.length, refinedLen: cleanedRefine.length,
        });
        emit('conclude', 'done', '质量达标，输出最终回复');
        // response 保持不变（原答案）
      } else {
        response = cleanedRefine;
        refined = true;
        log.info('refine.done', { duration: Date.now() - refineStarted, outLen: response.length });
        emit('conclude', 'done', `已优化，最终 ${response.length} 字`);
      }
    } else {
      emit('conclude', 'done', review.skipped ? '快速通道，直接输出' : '质量达标，输出最终回复');
    }
    const conclusionLabel = requiresHumanConfirmation
      ? '结论已形成，执行前需人工确认'
      : harnessResult.passed
        ? (refined ? '已优化并通过复核，可作为经营参考' : '已通过复核，可作为经营参考')
        : '结论已形成，建议结合风险提示复核';
    emitDecision('conclusion', { label: conclusionLabel });

    // 摘要更新 —— P0-3 异步化：不阻塞返回，由 server.js 收到 result 后异步跑
    // 这里返回一个 lazy promise-builder，server.js 决定何时 await
    const totalDuration = Date.now() - perceiveStarted;
    log.info('agent.done', { totalDuration, refined, reviewed: shouldReview });

    return {
      success: true,
      response, perception, plan, review, refined,
      recommendationPayload,
      harness: harnessResult,
      requiresHumanConfirmation,
      workflow: { name: workflow.name, label: workflow.label, reason: wfReason },
      traceId,
      totalDuration,
      // 摘要更新器：调用方在合适时机 await
      updateSummary: async () => {
        try {
          const prompt = `你在维护一段“商家经营记忆”。请在【原摘要】基础上增量更新，只输出更新后的完整摘要。

【原摘要】${summary || '(空)'}
【最新一轮】
商家：${message}
经营助手：${response}

更新规则：
1. 保留未被新信息推翻的长期事实，不记录寒暄和一次性噪声
2. 优先保留：主营品类/业务单元、经营目标、预算与周期、毛利/周转/风险偏好、明确排除项、已采纳或驳回的候选及原因
3. 区分长期偏好与本轮临时约束；不要把 Demo 模拟数据误写成真实商家事实
4. 简短要点式，控制在 180 字内，不输出解释

更新后的商家经营记忆：`;
          const { content } = await chat({
            step: 'perceive',
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.1,
            maxTokens: 260,
            traceId, log,
          });
          return content?.trim() || summary;
        } catch (err) {
          log.warn('summary.fail', { msg: err.message?.slice(0, 200) });
          return summary;
        }
      },
    };

  } catch (err) {
    log.error('agent.fatal', { err });
    const errorResponse = handleError(err, {
      step: 'agent_pipeline', message, identity, historyLength: history?.length || 0, traceId,
    });
    return {
      success: false,
      response: errorResponse.message,
      error: errorResponse.error,
      recoverySuggestion: errorResponse.recoverySuggestion,
      shouldRetry: errorResponse.shouldRetry,
      retryDelay: errorResponse.retryDelay,
      perception, traceId,
    };
  }
}

// ══════════════════════════════════════════════════════════════════
//  Helpers
// ══════════════════════════════════════════════════════════════════

/** heuristic plan（LLM 挂或跳过 plan 时兜底） */
function heuristicPlan(perception) {
  return {
    tone: perception.riskLevel === 'high' ? '审慎明确' : '专业务实',
    strategy: perception.missingInfo?.length ? '先利用可得数据分析，并明确关键缺失信息' : '基于经营数据形成可验证建议',
    goal: perception.goal || '',
    tools_to_use: defaultToolsFor(perception, ''),
    key_points: perception.key_intents || [],
    length: ['新品选品', '经营诊断', '活动备货'].includes(perception.scenario) ? 'long' : 'medium',
  };
}

/** review 触发决策（P0-3 关键：只在必要时跑） */
function decideShouldReview({ perception, response, workflow, toolsUsed, ragHit }) {
  // 高风险经营决策与合规场景一律 review
  if (perception.riskLevel === 'high' || ['风险合规', '投诉维权'].includes(perception.scenario)) return true;
  // 有工具调用的（可能有幻觉/时效性问题），且是需要事实核对的场景
  if (toolsUsed.length > 0) return true;
  // 命中知识库、长回复 → 值得核对是否与知识库一致
  if (ragHit && response.length >= 200) return true;
  // 功能引导和通用经营问答：无业务数据断言时走快速通道
  if (['功能引导', '通用经营问答'].includes(perception.scenario)) return false;
  // 其余场景：长回复才复盘
  if (response.length >= 300) return true;
  return false;
}

/** 强化后的 review（P1-4，修复问题2：区分"有证据"与"通用知识"两种模式） */
async function runReview({ message, perception, response, ragContext, toolResults, traceId, log }) {
  const hasEvidence = !!(ragContext || toolResults);

  const evidenceBlock = hasEvidence
    ? `【证据材料 — 用于事实核对】
${ragContext || ''}
${toolResults || ''}

accuracy：回复中的销量、毛利、趋势、库存、风险和规则必须与证据一致；若编造工具中不存在的经营数字或平台结论，accuracy ≤5，并列入 hallucination_risks。
grounding：只有关键经营断言均可回指证据时才为 true。`
    : `【无经营数据证据】
只允许回答方法论、操作引导或提出澄清问题；不得虚构商家指标、平台趋势、商品表现和规则结论。
grounding：若回复没有具体经营事实断言则为 true；若无依据给出具体数字或结论则为 false。`;

  const prompt = `你是商家经营 Agent 的回复质检员。请输出严格 JSON，不输出思维过程。

商家消息：${message}
感知：${JSON.stringify({ scenario: perception.scenario, category: perception.category, businessUnit: perception.businessUnit, riskLevel: perception.riskLevel, goal: perception.goal, constraints: perception.constraints })}
AI 回复：${response}

${evidenceBlock}

评分维度（各 1-10 分）：
- relevance: 是否答到点上
- personalization: 是否使用商家画像、偏好与约束形成差异化建议
- accuracy: 关键数字和经营事实是否有证据支持
- operability: 建议是否可操作，是否明确动作、对象/优先级、验证方式或时点
- consultant_tone: 是否温和礼貌、自然、像懂业务的真人顾问；不客服腔、不生硬、不说教
- risk_control: 是否标明风险，是否避免越权和绝对收益承诺
- concise: 是否简明

评分锚点：
- operability 10：每条建议都有“动作+对象+验证/时点”；6：有方向但缺对象或验证；1：只有分析没有动作。
- consultant_tone 10：像真人顾问，温和、尊重、直接；6：基本礼貌但略模板；1：生硬、命令式、客服腔或AI腔。
- accuracy 10：关键事实均可回指证据；6：有少量未证实但不影响决策；1：编造关键数字/规则。

评审原则：
- 有经营数据时检查结论是否忠于证据，不以语言华丽代替事实准确
- 没有经营数据时允许给方法论或追问信息，但不得伪造具体指标
- 高风险动作若未设置人工确认闸门，risk_control 必须低分
- 温和礼貌不等于客套；禁止“亲爱的”“很高兴为您服务”“作为AI”等模板腔

输出 JSON：
{
  "score": 综合(1-10 整数),
  "relevance": n, "personalization": n, "accuracy": n, "operability": n, "consultant_tone": n, "risk_control": n, "concise": n,
  "grounding": true|false,
  "hallucination_risks": ["仅列真正编造的机构承诺/数据，通用知识不算"],
  "issues": ["主要问题（若有）"],
  "suggestion": "改进建议（若需要）"
}`;

  try {
    const { content } = await chat({
      step: 'review',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      maxTokens: 400,
      traceId, log,
    });
    const parsed = safeParseJSON(content, {
      score: 8, grounding: null, issues: [], suggestion: '', hallucination_risks: [],
    });
    // LLM Judge 字段缺失/异常时，以确定性三维规则补齐，不让守门逻辑失效。
    const ruleQuality = evaluateAnswerQuality({ response, perception, evidence: collectEvidenceFromText(toolResults, ragContext) });
    parsed.accuracy = Number.isFinite(Number(parsed.accuracy)) ? Number(parsed.accuracy) : ruleQuality.dimensions.accuracy.score;
    parsed.operability = Number.isFinite(Number(parsed.operability)) ? Number(parsed.operability) : ruleQuality.dimensions.operability.score;
    parsed.consultant_tone = Number.isFinite(Number(parsed.consultant_tone)) ? Number(parsed.consultant_tone) : ruleQuality.dimensions.consultantTone.score;
    parsed.ruleQuality = ruleQuality;
    if (!Array.isArray(parsed.issues) || !parsed.issues.length) parsed.issues = ruleQuality.issues.map(i => i.issue);
    // 硬约束：无证据材料 → grounding 恒为 null（永不触发 grounding 型 refine）
    if (!hasEvidence) parsed.grounding = null;
    parsed._hasEvidence = hasEvidence;
    return parsed;
  } catch (err) {
    log.warn('review.llm_fail', { msg: err.message?.slice(0, 200) });
    const ruleQuality = evaluateAnswerQuality({ response, perception, evidence: collectEvidenceFromText(toolResults, ragContext) });
    return {
      score: ruleQuality.overall, grounding: null,
      issues: ruleQuality.issues.map(i => i.issue),
      suggestion: ruleQuality.optimizationHints.map(i => i.hint).join('；'),
      accuracy: ruleQuality.dimensions.accuracy.score,
      operability: ruleQuality.dimensions.operability.score,
      consultant_tone: ruleQuality.dimensions.consultantTone.score,
      ruleQuality, _fallback: true,
    };
  }
}

/** refine：有证据时严格按证据改写，无证据时只给方法和信息缺口。 */
async function runRefine({ message, perception, originalResponse, review, ragContext, toolResults, traceId, log }) {
  const hasEvidence = !!(ragContext || toolResults);

  const evidenceConstraint = hasEvidence
    ? `【必须依据的材料】
${ragContext || ''}
${toolResults || ''}
要求：涉及商家指标、商品表现、平台趋势、规则和库存建议时，只能使用上面材料里的信息，不要编造。`
    : `当前没有经营数据证据。可以回答方法论或说明还需哪些信息，但不得虚构商家数据、平台趋势、商品表现或规则结论。`;

  const prompt = `请根据问题清单改进下面这条 AI 回复。只输出改进后的回复正文，不要解释、不要标签、不要"重写后:"前缀。

【用户原消息】${message}
【感知】${perception.scenario} · ${perception.category} · 风险${perception.riskLevel} · 目标${perception.goal || '未明确'}

【原回复】
${originalResponse}

【发现的问题】${(review.issues || []).join('；') || '(无具体问题)'}
【幻觉风险】${(review.hallucination_risks || []).join('；') || '(无)'}
【改进建议】${review.suggestion || '语气更自然，表达更精准'}

${evidenceConstraint}

不可违背的改写目标（必须做到）：
A. 可操作——每条建议必须包含“动作+对象/优先级+验证方式或时点”，不能只有分析没有动作。
B. 真人语气——像一位懂业务的同事/顾问，温和、尊重、直接；不说教、不居高临下。
C. 准确——涉及商家数据、商品表现、平台趋势、规则结论时，只能使用上述材料里的信息。

改进要求：
1. 保留原回复中【正确的核心答案】，只修语气/结构/表述问题
2. 若原回复本身正确，只需润色，不要推翻结论
3. 保留证据来源、风险提示和人工确认要求，不要输出模型思维过程或旁白
4. 不为显得完整而增加未经证实的数据，宁可明确说“暂时没有”或“需要进一步确认”
5. 每条建议保持简短完整，分点用「-」开头，收尾要完整不中途截断`;

  const { content } = await chat({
    step: 'refine',
    messages: [{ role: 'user', content: prompt }],
    traceId, log,
  });
  return content || originalResponse;
}

/**
 * 拒答守卫（修复问题2 的兜底）：
 * 若"优化后"出现拒答/无能为力措辞，而原回复没有，则判定优化把好答案改坏了，回退原回复。
 */
const REFUSAL_RE = /无法(回答|检索|获取|提供|查到|查询)|没法(联网|查)|不能回答|无可奉告|我(只|仅)是.{0,6}(机器人|助手|AI).{0,10}(无法|不能)|超出.{0,6}(能力|范围).{0,6}(无法|不能)/;
function isRefusal(text) {
  return REFUSAL_RE.test(String(text || ''));
}

/** 构建 execute 步骤 system prompt（保留旧版所有加固） */
function buildExecuteSystem({ workflowSystemPrompt, summary, perception, ragContext, toolResults, hasWebSearch, requiresHumanConfirmation }) {
  const sections = [];

  // 顶部：工具数据（最高优先级）
  if (toolResults) {
    if (hasWebSearch) {
      sections.push(`【实时工具数据 — 最高优先级】
以下内容通过工具刚刚实时获取，必须作为你回答的事实来源：

${toolResults}

回答硬性要求：
1. 禁止说"我无法检索"/"我没法联网"/"知识截止于..."等任何回避表达
2. 必须基于上面的工具数据回答
3. web_search 结果用 title/snippet 简洁小结
4. 末尾"参考来源："列 2-3 条真实链接（来自 url 字段）
5. 不允许编造链接或来源`);
    } else {
      sections.push(`【工具数据】\n${toolResults}`);
    }
  }

  // 中部：workflow + skills（作为角色人设）
  sections.push(workflowSystemPrompt);

  // 记忆
  if (summary) {
    sections.push(`【长期记忆摘要】\n${summary}\n请保持对话连贯性，不要重复询问已知信息。`);
  }

  if (perception.scenario === '新品选品') {
    // 选品任务上下文
    const pb = perception.priceBand;
    sections.push(`【本次选品需求】
- 价位段：${pb ? `${pb.min}-${pb.max} 元` : '未指定（用店铺核心价位段兜底，不要反问）'}
- 优先目标：${(perception.priorities || []).join('、') || '综合（周转/毛利/风险均衡）'}
- 排除项：${(perception.exclude || []).join('、') || '无'}
- 原始诉求：${perception.goal || '按店铺画像推荐'}`);
    sections.push(`【输出纪律】
1. 正文只写一句开场白（≤50字），其余全部进 recommendationPayload JSON。
2. 正文里禁止写商品表格或逐条清单。
3. 只用工具返回的真实数据，不编造型号/价格/销量/趋势分。
4. 不反问、不要求补充信息；直接给 3 个候选。`);
  } else {
    // 诊断/备货/风控/咨询：普通文本，但强调简洁、不堆表格、不过度反问
    sections.push(`【本次经营需求】场景：${perception.scenario}；诉求：${perception.goal || '按上下文判断'}`);
    sections.push(`【输出纪律】直接给结论和要点，分点简洁，避免大段表格和套话；信息不足先用已知数据给结果，只在确有必要时问一个关键问题。`);
  }

  return sections.filter(Boolean).join('\n\n');
}

function defaultToolsFor(perception = {}, message = '') {
  const productId = String(message).match(/(?:P-PHONE|SKU-PHONE)-\d{3}/)?.[0];
  const days = /(\d{1,2})\s*天/.test(String(message));
  switch (perception.scenario) {
    case '新品选品':   return ['get_merchant_profile', 'get_platform_trends', 'search_product_pool'];
    case '经营诊断':   return ['get_merchant_profile', 'get_business_metrics'];
    case '活动备货':   return productId && days ? ['get_business_metrics', 'estimate_stock_plan'] : ['get_business_metrics'];
    case '风险合规':   return productId ? ['check_product_risk'] : ['get_merchant_profile'];
    default:           return []; // 经营咨询：通常无需工具，直接答
  }
}

function extractToolArgs(toolName, message, perception) {
  const pb = perception?.priceBand;
  const productId = String(message || '').match(/(?:P-PHONE|SKU-PHONE)-\d{3}/)?.[0];
  const days = Number(String(message || '').match(/(\d{1,2})\s*天/)?.[1]);
  const argMap = {
    get_merchant_profile: () => ({ includePreferences: true, includeHistory: true }),
    get_business_metrics: () => ({ includeCategoryBreakdown: true, includeOrderDetails: true, includeAfterSalesDetails: true }),
    get_platform_trends: () => ({ limit: 10 }),
    search_product_pool: () => ({
      ...(pb ? { minPrice: pb.min, maxPrice: pb.max } : {}),
      excludeHighRisk: true, sortBy: 'trendScore', sortOrder: 'desc', limit: 8,
    }),
    check_product_risk: () => productId ? ({ productId }) : ({}),
    estimate_stock_plan: () => productId && days ? ({ productId, targetDays: days, safetyFactor: 1.2 }) : ({}),
  };
  return (argMap[toolName] || (() => ({})))();
}

function summarizeTool(toolName, result) {
  if (!result || result.error) return `err:${result?.error || 'unknown'}`;
  if (toolName === 'web_search') return `engine=${result.engine || '?'} count=${result.count || 0}`;
  if (typeof result === 'object' && result.found !== undefined) return `found=${result.found}`;
  return 'ok';
}
function shortJson(obj) {
  try { return JSON.stringify(obj).slice(0, 100); } catch { return '?'; }
}

function normalizePlan(plan, perception) {
  const value = plan && typeof plan === 'object' ? plan : heuristicPlan(perception);
  return {
    tone: String(value.tone || '专业务实').slice(0, 40),
    strategy: String(value.strategy || '基于数据回答').slice(0, 160),
    goal: String(value.goal || perception.goal || '').slice(0, 160),
    tools_to_use: Array.isArray(value.tools_to_use) ? [...new Set(value.tools_to_use.filter(v => typeof v === 'string'))] : [],
    key_points: Array.isArray(value.key_points) ? value.key_points.filter(v => typeof v === 'string').slice(0, 8) : [],
    length: ['short', 'medium', 'long'].includes(value.length) ? value.length : 'medium',
  };
}

function publicPerception(p = {}) {
  const keys = ['scenario', 'category', 'priceBand', 'priorities', 'exclude', 'goal', 'summary'];
  return Object.fromEntries(keys.map(key => [key, p[key]]));
}
function publicPlan(plan = {}) {
  return { goal: plan.goal, strategy: plan.strategy, tone: plan.tone, tools: plan.tools_to_use, keyPoints: plan.key_points, length: plan.length };
}
function summarizeMemory(summary) { return String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 180); }
function sanitizePublicData(value, depth = 0) {
  if (depth > 5 || value == null) return value;
  if (typeof value === 'string') return value.slice(0, 500);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizePublicData(item, depth + 1));
  const blocked = /^(prompt|messages|raw|reasoning|chainOfThought|cot|systemPrompt)$/i;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !blocked.test(key)).map(([key, item]) => [key, sanitizePublicData(item, depth + 1)]));
}
function collectEvidence(toolsUsed, ragContext) {
  const evidence = toolsUsed.filter(item => item.success).map(item => ({ source: item.toolName, data: item.result }));
  if (ragContext) evidence.push({ source: 'knowledge_base', data: String(ragContext).slice(0, 4000) });
  return evidence;
}

function collectEvidenceFromText(toolResults, ragContext) {
  const evidence = [];
  if (toolResults) evidence.push({ source: 'tool_results', data: String(toolResults).slice(0, 12000) });
  if (ragContext) evidence.push({ source: 'knowledge_base', data: String(ragContext).slice(0, 4000) });
  return evidence;
}
function parseRecommendationJSON(response) {
  const text = String(response || '');
  // 1) 优先解析完整的 ```json ... ``` 代码块
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const block of blocks.reverse()) {
    const parsed = safeParseJSON(block[1], null);
    const payload = parsed?.recommendationPayload || parsed;
    if (payload && typeof payload === 'object' && ('candidates' in payload || 'summary' in payload)) return payload;
  }
  // 2) 兜底：代码块可能被 max_tokens 截断（没有闭合 ```），从第一个 { 到最后一个 } 尝试
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const parsed = safeParseJSON(text.slice(first, last + 1), null);
    const payload = parsed?.recommendationPayload || parsed;
    if (payload && typeof payload === 'object' && ('candidates' in payload || 'summary' in payload)) return payload;
  }
  return null;
}

// 从候选池按价位段直接取真实商品（代码侧兜底，杜绝模型编造/漏调工具）
function poolFallbackCandidates(perception) {
  let products = [];
  try {
    const data = require('../data/merchant-demo.json');
    products = Array.isArray(data.candidateProducts) ? data.candidateProducts.slice() : [];
  } catch { return []; }
  const pb = perception?.priceBand;
  const exHighRisk = true;
  let filtered = products.filter(p => {
    if (exHighRisk && p.returnRisk === 'high') return false;
    if (pb && Number.isFinite(pb.min) && Number.isFinite(pb.max)) {
      const price = p.suggestedRetailPrice || 0;
      if (price < pb.min * 0.9 || price > pb.max * 1.1) return false;
    }
    return true;
  });
  if (!filtered.length) filtered = products.filter(p => p.returnRisk !== 'high');
  return filtered.sort((a, b) => (b.trendScore || 0) - (a.trendScore || 0)).slice(0, 3);
}
function buildRecommendationPayload({ perception, response, toolsUsed }) {
  // 仅选品场景产出商品卡；诊断/备货/咨询走普通文本回复
  if (perception.scenario !== '新品选品') return null;
  const parsed = parseRecommendationJSON(response) || {};
  const poolFromTool = toolsUsed.find(item => item.toolName === 'search_product_pool' && item.success)?.result?.products || [];
  const evidence = toolsUsed.filter(item => item.success).map(item => ({ source: item.toolName, isDemo: item.result?.isDemo === true }));

  // 真实商品名集合（工具返回 + 数据文件），用于剔除模型编造的候选
  const realNames = new Set(poolFromTool.map(p => p.name));
  try {
    const data = require('../data/merchant-demo.json');
    (data.candidateProducts || []).forEach(p => realNames.add(p.name));
  } catch { /* ignore */ }

  const cardFromPool = item => ({
    productId: item.productId,
    name: item.name,
    opportunityScore: Math.round((item.trendScore || 0) * 0.55 + (item.grossMarginRate || 0) * 100 * 0.3 + Math.max(0, 100 - (item.competitionIndex || 50)) * 0.15),
    reason: `趋势分 ${item.trendScore}，模拟毛利率 ${(Number(item.grossMarginRate || 0) * 100).toFixed(1)}%，预计月销 ${item.estimatedMonthlySales} 件`,
    evidence: `趋势分 ${item.trendScore} · 毛利率 ${(Number(item.grossMarginRate || 0) * 100).toFixed(1)}% · 预计月销 ${item.estimatedMonthlySales} 件 · 库存 ${item.availableStock}`,
    risk: item.riskTags?.length ? item.riskTags.join('、') : `售后风险 ${item.returnRisk || '低'}`,
    action: `先按起订量 ${item.minimumOrderQuantity || '-'} 件小批试销，采购前复核供应商与合规`,
  });

  // 1) 取模型候选，但只保留能在真实池里溯源到的（剔除编造），最多 3
  let candidates = (Array.isArray(parsed.candidates) ? parsed.candidates : [])
    .filter(c => c && c.name && realNames.has(c.name))
    .slice(0, 3);

  // 2) 不足 3 个 → 用代码侧候选池按价位段补齐（保证真实、恰好 3 卡、不编造）
  if (candidates.length < 3) {
    const have = new Set(candidates.map(c => c.name));
    for (const item of poolFallbackCandidates(perception)) {
      if (candidates.length >= 3) break;
      if (!have.has(item.name)) { candidates.push(cardFromPool(item)); have.add(item.name); }
    }
  }
  if (!candidates.length) return null;

  return {
    summary: typeof parsed.summary === 'string' && parsed.summary.length <= 60 ? parsed.summary : '结合你的店铺画像与市场趋势，筛选了以下候选供你对比。',
    candidates,
    evidence: Array.isArray(parsed.evidence) && parsed.evidence.length ? parsed.evidence : evidence,
    risks: Array.isArray(parsed.risks) ? parsed.risks : ['所有业务数据均为 Demo 模拟，真实采购前需人工复核'],
    nextActions: Array.isArray(parsed.nextActions) ? parsed.nextActions : ['如需更精准，可补充预算或优先目标'],
  };
}
function stripRecommendationJSON(response) {
  let text = String(response || '');
  // 去掉所有 ```...``` 代码块（含被截断未闭合的）
  text = text.replace(/```[\s\S]*$/g, '');
  // 去掉正文里从第一个 { 开始的裸 JSON（模型可能没用代码块包裹）
  const brace = text.indexOf('{');
  if (brace >= 0) text = text.slice(0, brace);
  text = text.trim();
  // 只保留第一行/第一句作为开场白，控制在 60 字内
  const firstLine = text.split('\n').map(s => s.trim()).filter(Boolean)[0] || '';
  const oneLine = firstLine.slice(0, 60);
  return oneLine || '结合你的店铺画像与市场趋势，筛选了以下候选供你对比。';
}

module.exports = {
  runAgent, decideShouldReview, isRefusal, heuristicPlan, defaultToolsFor,
  normalizePlan, publicPerception, buildRecommendationPayload, sanitizePublicData,
};
