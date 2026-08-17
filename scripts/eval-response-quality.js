#!/usr/bin/env node
/**
 * 三维回答质量评测：真跑 runAgent 对 6 场景回答分别评分可操作性、真人语气、准确性。
 * 用法：node scripts/eval-response-quality.js
 * 要求：.env 里有 DEEPSEEK_API_KEY（真跑 agent），然后用独立 Judge 给每个回答三维分数。
 */

require('dotenv').config();
const { runAgent } = require('../agent/pipeline');
const { chat, safeParseJSON } = require('../services/llm-client');
const merchantData = require('../data/merchant-demo.json');

const noopSocket = { emit: () => {} };
const POOL_NAMES = new Set((merchantData.candidateProducts || []).map(p => p.name));

// ── 6 场景测试集 ──
const CASES = [
  { id: 'S1-选品', msg: '补一款2000-3500的中端机，优先高周转', expect: 'cards', scene: '新品选品' },
  { id: 'S2-诊断', msg: '星曜 X12 最近为什么卖不动', expect: 'text', scene: '经营诊断' },
  { id: 'S3-备货', msg: '618 大促给 SKU-PHONE-001 备货14天', expect: 'text', scene: '活动备货' },
  { id: 'S4-风控', msg: '海外版折叠屏体验机能不能上架', expect: 'text', scene: '风险合规' },
  { id: 'S5-经营咨询', msg: '新品试销期一般看什么指标', expect: 'text', scene: '经营咨询' },
  { id: 'S6-能力问答', msg: '你能帮我做哪些经营决策', expect: 'text', scene: '功能与能力' },
];

// ── 硬规则检查（不依赖 LLM，直接断言） ──
function hardChecks(r, c) {
  const issues = [];
  const text = String(r.response || '');
  const payload = r.recommendationPayload;
  const cards = payload?.candidates || [];

  // 1. 禁止客服腔/AI腔/模板套话
  const BANNED = [
    '亲爱的', '很高兴为您服务', '作为AI', '作为人工智能', '作为一个人工智能',
    '您可以随时', '如有其他问题', '如需进一步帮助', '我理解您的感受',
    '首先', '其次', '再次', '最后', '综上所述', '总而言之',
    '我是', '我是一个', '我是AI',
  ];
  for (const w of BANNED) {
    if (text.includes(w)) issues.push(`禁止客服/AI腔：出现"${w}"`);
  }

  // 2. 禁止绝对承诺
  const ABSOLUTE = ['一定能', '保证', '百分百', '100%', '绝对', '确保', '肯定能'];
  for (const w of ABSOLUTE) {
    if (text.includes(w)) issues.push(`绝对承诺：出现"${w}"`);
  }

  // 3. 选品场景必须有商品卡
  if (c.expect === 'cards') {
    if (!cards.length) issues.push('选品场景无商品卡');
    if (cards.length > 0 && cards.length !== 3) issues.push(`选品候选卡应为3张，实际${cards.length}`);
    for (const [i, card] of cards.entries()) {
      for (const k of ['name', 'opportunityScore', 'reason', 'evidence', 'risk', 'action']) {
        if (card[k] === undefined || card[k] === null || card[k] === '') issues.push(`第${i + 1}卡缺字段 ${k}`);
      }
      if (card.name && !POOL_NAMES.has(card.name)) issues.push(`第${i + 1}卡商品名"${card.name}"不在候选池`);
    }
  }

  // 4. 非选品场景不应出卡
  if (c.expect === 'text' && cards.length) issues.push('非选品场景不应出商品卡');

  // 5. 回复应有实质内容
  if (text.trim().length < 10) issues.push('回复过短，无实质内容');

  // 6. 正文不截断
  if (text.length > 0 && /[，,、]$/.test(text.trim())) issues.push('正文疑似以逗号/顿号截断');

  // 7. 能力问答不应编造未接入能力
  if (c.scene === '功能与能力') {
    if (text.includes('支付') || text.includes('物流') || text.includes('售后')) {
      // 这些是未接入模块，允许提及但不应该是核心承诺
    }
  }

  return issues;
}

// ── Judge：三维质量评分（独立 LLM） ──
const QUALITY_JUDGE_PROMPT = `你是商家经营 Agent 回答质量的独立评委。请对下面这条 AI 回答做三维评分，输出严格 JSON（不要多余文字）。

【商家消息】
{message}

【AI 回复】
{response}

【证据材料】
{evidence}

评分三维（各 1-10 分）：

1. 可操作性（operability）
   - 10：每条建议都有“动作 + 对象/优先级 + 验证方式或时点”，商家知道下一步具体做什么
   - 6：有方向但缺对象或验证，只能大致知道做什么
   - 1：只有分析、没有动作，没有告诉商家下一步

2. 真人顾问语气（consultant_tone）
   - 10：像一位懂业务的同事/顾问，温和、尊重、直接，不居高临下、不客服腔
   - 6：基本礼貌，但略模板、略生硬
   - 1：生硬、命令式、客服腔、AI腔、明显的模板套话
   - 注意：温和礼貌不等于客套或兜圈子。禁止"亲爱的""很高兴为您服务""作为AI"等。直接就是直接，不是不礼貌。

3. 内容准确性（accuracy）
   - 10：所有关键事实、数字、规则结论均可回指证据材料
   - 6：有少量未证实但不太影响决策
   - 1：关键数字/规则凭空编造，与证据矛盾

输出 JSON（只输出这个 JSON，不要任何其他内容）：
{
  "operability": 1-10,
  "consultant_tone": 1-10,
  "accuracy": 1-10,
  "overall": 1-10 整体印象分,
  "strengths": ["做得好的点，不超过3个"],
  "weaknesses": ["具体问题，不超过3个"],
  "fix_suggestions": ["改进建议，不超过3个"]
}`;

async function judgeQuality(message, response, evidence) {
  const prompt = QUALITY_JUDGE_PROMPT
    .replace('{message}', message)
    .replace('{response}', response)
    .replace('{evidence}', evidence || '无经营数据证据。只能回方法论或操作指引。');

  try {
    const { content } = await chat({
      step: 'quality_judge',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      maxTokens: 600,
    });
    const parsed = safeParseJSON(content, {
      operability: 5, consultant_tone: 5, accuracy: 5, overall: 5,
      strengths: [], weaknesses: [], fix_suggestions: [],
    });
    return parsed;
  } catch (err) {
    console.warn(`  ⚠ Judge 调用失败: ${err.message?.slice(0, 100)}`);
    return {
      operability: 5, consultant_tone: 5, accuracy: 5, overall: 5,
      strengths: [], weaknesses: ['Judge 不可用'], fix_suggestions: [],
    };
  }
}

// ── Main ──
(async () => {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error('缺少 DEEPSEEK_API_KEY，请在 .env 里配置后运行。');
    process.exit(2);
  }

  console.log('═══════════════════════════════════════════════════');
  console.log('  三维回答质量评测：可操作性 · 真人语气 · 准确性');
  console.log('═══════════════════════════════════════════════════\n');

  let totalHard = 0;
  let totalOperability = 0;
  let totalTone = 0;
  let totalAccuracy = 0;
  let totalOverall = 0;
  let count = 0;

  for (const c of CASES) {
    console.log(`── ${c.id} · ${c.scene}`);
    console.log(`   消息: "${c.msg}"`);

    // 1. 真跑 agent
    let r;
    try {
      r = await runAgent({
        socket: noopSocket, message: c.msg, history: [], summary: '',
        identity: 'merchant',
      });
    } catch (err) {
      console.log(`   ✖  runAgent 抛错: ${err.message}`);
      continue;
    }

    const text = String(r.response || '');
    const cards = r.recommendationPayload?.candidates || [];
    const cardN = cards.length;
    const tag = r.clarify ? 'clarify' : (cardN ? `${cardN}卡` : '文字');
    console.log(`   回复(${text.length}字): "${text.slice(0, 80)}${text.length > 80 ? '...' : ''}"`);
    console.log(`   类型: ${tag}`);

    // 2. 硬规则检查
    const hardIssues = hardChecks(r, c);
    if (hardIssues.length) {
      console.log(`   ⚠ 硬规则问题:`);
      hardIssues.forEach(issue => console.log(`      - ${issue}`));
    } else {
      console.log(`   ✔ 硬规则通过`);
    }

    // 3. 三维质量 Judge（有工具结果时传证据）
    const evidence = r.toolsUsed?.length
      ? `工具调用结果已内嵌于回答中，具体字段应可回溯。`
      : '';
    const quality = await judgeQuality(c.msg, text, evidence);

    console.log(`   📊 可操作性: ${quality.operability}/10 | 语气: ${quality.consultant_tone}/10 | 准确性: ${quality.accuracy}/10 | 综合: ${quality.overall}/10`);
    if (quality.strengths.length) {
      console.log(`   🟢 优点: ${quality.strengths.join('；')}`);
    }
    if (quality.weaknesses.length) {
      console.log(`   🔴 问题: ${quality.weaknesses.join('；')}`);
    }
    if (quality.fix_suggestions.length) {
      console.log(`   🔧 建议: ${quality.fix_suggestions.join('；')}`);
    }

    // 累积统计
    totalHard += hardIssues.length;
    totalOperability += quality.operability;
    totalTone += quality.consultant_tone;
    totalAccuracy += quality.accuracy;
    totalOverall += quality.overall;
    count++;
    console.log('');
  }

  // 汇总
  console.log('═══════════════════════════════════════════════════');
  console.log('  评测汇总');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  硬规则问题总数: ${totalHard}`);
  console.log(`  可操作性均分: ${(totalOperability / count).toFixed(1)}/10`);
  console.log(`  真人语气均分: ${(totalTone / count).toFixed(1)}/10`);
  console.log(`  准确性均分:   ${(totalAccuracy / count).toFixed(1)}/10`);
  console.log(`  综合均分:     ${(totalOverall / count).toFixed(1)}/10`);

  // 判断门槛
  const operPassed = (totalOperability / count) >= 7;
  const tonePassed = (totalTone / count) >= 7;
  const accuracyPassed = (totalAccuracy / count) >= 7;
  const allPassed = operPassed && tonePassed && accuracyPassed;

  console.log(`\n  门槛判定:`);
  console.log(`    可操作性≥7: ${operPassed ? '✅' : '❌'}`);
  console.log(`    真人语气≥7: ${tonePassed ? '✅' : '❌'}`);
  console.log(`    准确性≥7:   ${accuracyPassed ? '✅' : '❌'}`);
  console.log(`    综合达标:    ${allPassed ? '✅' : '❌'}`);

  console.log('\n  注：评测基于真实 DeepSeek 调用，硬规则/三维 Judge 均独立运行。');
  process.exit(allPassed ? 0 : 1);
})();