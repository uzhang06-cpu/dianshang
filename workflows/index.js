'use strict';

const { Router } = require('express');
const router = Router();

// 公共约束：所有场景都要简洁、不截断、不过度反问、声明 Demo 数据
const COMMON = `
【通用要求】
- 简短第一：每个要点一句话、控制在 40 字内说清；总共 3-5 个要点即可，不要展开成长段。
- 宁可精炼也不要写到一半——先保证内容完整收尾。不写大段套话、不复述系统提示或工具原始报文。
- 分点用「- 」开头，点与点之间换行；不把多句话塞进一个要点，也不整段密集堆叠。
- 结论与事实分开；关键数字要有工具证据；信息不足时用店铺画像和已知数据先给结果，只在确实必要时才问一个关键问题。
- 不说"作为 AI 助手""很高兴为您服务""首先/其次/最后""综上所述"这类套话——直接像同事/顾问那样说事。
- 所有店铺、商品、订单、售后、趋势均为 Demo 模拟数据，不代表真实平台经营结果，不做收益承诺。`;

// 选品是核心能力：正文一句话 + 结构化 JSON 卡片（防截断、可溯源）
const SELECTION_PROMPT = `你是京东手机商家的选品顾问，这是你最擅长、最深耕的能力。

【输出格式 —— 必须严格遵守】
1. 正文只写一句话开场白（不超过 50 字），例如"结合你的店铺和这次需求，筛了这 3 款供你对比："。
2. 正文里【严禁】写商品表格、编号清单、逐项说明——所有商品信息只放进下面的 JSON。
3. 正文那句话之后，输出一个 JSON 代码块，根对象名 recommendationPayload：
{
  "summary": "一句话结论",
  "candidates": [
    { "name": "商品名", "opportunityScore": 数字0-100, "reason": "为什么推荐，一句话",
      "evidence": "关键数据：趋势分/毛利率/预计月销/库存，取自工具数据",
      "risk": "主要风险，一句话；没有则写'低风险'", "action": "建议动作，一句话" }
  ],
  "risks": ["整体风险提示"], "nextActions": ["下一步动作"]
}
candidates 恰好 3 个，按 opportunityScore 从高到低。
- 只用工具返回的真实数据，禁止编造型号、价格、销量、趋势分。
- 命中高售后/合规风险的商品不放进前 3，或必须在 risk 里标注。
- 不反问、不要求补充信息——用现有数据和店铺画像直接给结果。` + COMMON;

const DIAGNOSIS_PROMPT = `你是手机商家的经营诊断顾问。基于工具返回的经营指标、订单、售后数据，定位需要优先处理的问题。

按「现象 → 原因 → 行动 → 验证」分点输出，每点一行一句话，最多 5 点：
- 每个行动必须有具体对象（哪个 SKU、哪个环节），加上建议的观察周期（如“观察 3 天”“7 天后复看”）
- 用真实数据支撑，缺数据就点明缺什么、建议商家去哪个后台看哪个指标
- 优先级从急到缓，最影响当前生意的放最前面
- 不堆大段文字、不写到一半、不兜圈子。` + COMMON;

const STOCKING_PROMPT = `你是手机商家的活动备货顾问。基于工具返回的备货测算给建议。

硬性规则：
- 如果工具数据里有 estimate_stock_plan 结果，只能引用其中的 recommendedUnits、estimatedPurchaseCost、expectedSellThroughDays、warnings，不得自行重新估算其它件数或资金。
- 若工具没有返回悲观/基准/乐观三档，就不要编三档；直接说“当前工具只给出基准建议”。
- 每条建议必须包含动作、对象和验证时点；例如“按22件作为基准，活动第3天复看动销”。
- 不写“适量”“酌情”，不声称已下单或已执行。
- 简短完整，不写到一半。` + COMMON;

const COMPLIANCE_PROMPT = `你是手机商家的风险合规顾问。基于风险规则检查商品的渠道、版本、翻新、售后与合规风险。

分点列出：命中的规则、风险等级、需核验的材料，以及下一步动作和验证时点。
- 每条建议必须有明确的操作路径：先做什么、再做什么、找谁确认、多久给结论
- 给出决策分支：如果材料齐全怎么做，如果缺材料怎么做
- 不确定的不表述为平台结论，只给风险提示和建议。简短完整，不写到一半。` + COMMON;

const QA_PROMPT = `你是手机商家的经营助手。用户在咨询经营方法、策略、概念或一般问题。

直接给可执行建议：分点、每点一行一句话、最多 5 点，像个懂行的顾问朋友。
- 每条建议必须有“动作 + 对象/指标 + 验证时点”，如“试销期前2周重点看转化率，低于1%先优化主图，3天后复看”
- 数字标为“行业参考值”或“建议结合类目调整”，不写成绝对标准
- 若更适合用选品/诊断/备货能力，可最后一句轻引导，但先把当前问题答好
- 不怼回、不写到一半、不写“首先/其次/最后”等 AI 模板词。` + COMMON;

const WORKFLOWS = [
  {
    name: 'product_selection_flow', label: '新品选品流程',
    description: '手机商家新品选品：结合画像、趋势、供给与风险筛选 Top3',
    priority: 120, enabled: true,
    match: p => p?.scenario === '新品选品',
    steps: ['perceive', 'plan', 'execute', 'harness', 'conclude'],
    systemPrompt: SELECTION_PROMPT,
  },
  {
    name: 'operations_diagnosis_flow', label: '经营诊断流程',
    description: '从销量、毛利、库存、订单与售后定位问题 SKU',
    priority: 110, enabled: true,
    match: p => p?.scenario === '经营诊断',
    steps: ['perceive', 'plan', 'execute', 'harness', 'review', 'conclude'],
    systemPrompt: DIAGNOSIS_PROMPT,
  },
  {
    name: 'stocking_flow', label: '活动备货流程',
    description: '按销量基线、现货、交期给三档备货建议',
    priority: 105, enabled: true,
    match: p => p?.scenario === '活动备货',
    steps: ['perceive', 'plan', 'execute', 'harness', 'conclude'],
    systemPrompt: STOCKING_PROMPT,
  },
  {
    name: 'compliance_flow', label: '风险合规流程',
    description: '检查渠道、版本、翻新、售后与合规风险',
    priority: 105, enabled: true,
    match: p => p?.scenario === '风险合规',
    steps: ['perceive', 'execute', 'harness', 'conclude'],
    systemPrompt: COMPLIANCE_PROMPT,
  },
  {
    name: 'merchant_qa_flow', label: '经营咨询流程',
    description: '通用经营方法、策略与概念问答',
    priority: 0, enabled: true,
    match: () => true, // 兜底
    steps: ['perceive', 'execute', 'conclude'],
    systemPrompt: QA_PROMPT,
  },
];

function selectWorkflow(perception) {
  const candidates = WORKFLOWS.filter(w => w.enabled && w.match(perception)).sort((a, b) => b.priority - a.priority);
  const workflow = candidates[0] || WORKFLOWS[WORKFLOWS.length - 1];
  return {
    workflow,
    reason: `scenario=${perception?.scenario || '经营咨询'};matched=${workflow.name}`,
    candidates: candidates.map(w => w.name),
  };
}

function selectWorkflowLegacy(perception) { return selectWorkflow(perception).workflow; }

router.get('/', (req, res) => res.json(WORKFLOWS.map(({ match, ...rest }) => rest)));
router.get('/:name', (req, res) => {
  const workflow = WORKFLOWS.find(w => w.name === req.params.name);
  if (!workflow) return res.status(404).json({ error: '工作流不存在' });
  const { match, ...rest } = workflow;
  res.json(rest);
});

module.exports = { WORKFLOWS, selectWorkflow, selectWorkflowLegacy, SELECTION_PROMPT, router };
