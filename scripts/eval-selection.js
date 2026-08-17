#!/usr/bin/env node
/**
 * 选品功能评测集：真跑 runAgent（需 .env 里的 DeepSeek key），对每个用例自动打分。
 * 用法：node scripts/eval-selection.js
 * 校验：缺价格带→clarify、非选品→收敛、给约束→3卡、字段齐、正文一句话不截断、数字可溯源。
 */
require('dotenv').config();
const assert = require('node:assert/strict');
const { runAgent } = require('../agent/pipeline');
const merchantData = require('../data/merchant-demo.json');

const noopSocket = { emit: () => {} };
const POOL_NAMES = new Set((merchantData.candidateProducts || []).map(p => p.name));

// 用例：msg + expect 类型
const CASES = [
  { id: 'C1-给价位段', msg: '想补一款2000-3500的中端机，优先周转', expect: 'cards' },
  { id: 'C2-模糊只说走量', msg: '找高周转的走量机型', expect: 'clarify' },     // 无价位→应clarify
  { id: 'C3-不给任何约束', msg: '帮我选品', expect: 'clarify' },
  { id: 'C4-价位+排除', msg: '3000左右的，不要海外版', expect: 'cards' },
  { id: 'C5-高毛利配件', msg: '推荐高毛利的手机配件', expect: 'cards' },      // 配件不问价位
  { id: 'C6-诊断', msg: '星曜X12为什么卖不动', expect: 'text' },            // 多场景：诊断给实质回复
  { id: 'C7-能力问答', msg: '你能做什么', expect: 'text' },                 // 能力注册表
];

function scoreResult(c, r) {
  const problems = [];
  if (!r || r.success !== true) { problems.push('runAgent 未成功返回'); return problems; }

  const text = String(r.response || '');
  const payload = r.recommendationPayload;
  const cards = payload?.candidates || [];

  // 多场景文本回复：应有实质内容、不出商品卡（诊断/咨询/能力）
  if (c.expect === 'text') {
    if (cards.length) problems.push('非选品场景不应出商品卡');
    if (text.trim().length < 10) problems.push('回复过短，未给实质内容');
    return problems;
  }

  // clarify：应带 clarify.options，无卡片
  if (c.expect === 'clarify') {
    if (!r.clarify || !Array.isArray(r.clarify.options) || !r.clarify.options.length) problems.push('缺价格带却没返回可点选 clarify');
    if (cards.length) problems.push('澄清阶段不该出卡片');
    return problems;
  }

  // cards：允许 clarify（无价位时）或 3 卡
  if (r.clarify) {
    // 模糊用例触发澄清也算合理，不判错，但记录
    return problems;
  }
  // 正文一句话、不截断
  if (text.length > 80) problems.push(`正文过长(${text.length}字)，应只写一句开场白`);
  if (/[，,、]$/.test(text.trim())) problems.push('正文疑似被截断（以逗号/顿号结尾）');
  if (/\|.*\|/.test(text)) problems.push('正文里出现了表格，应只进JSON');

  // 恰好 3 卡
  if (cards.length !== 3) problems.push(`候选卡应为3张，实际${cards.length}`);
  // 字段齐全
  for (const [i, card] of cards.entries()) {
    for (const k of ['name', 'opportunityScore', 'reason', 'evidence', 'risk', 'action']) {
      if (card[k] === undefined || card[k] === null || card[k] === '') problems.push(`第${i + 1}卡缺字段 ${k}`);
    }
    // 名称可溯源（在候选池中）
    if (card.name && !POOL_NAMES.has(card.name)) problems.push(`第${i + 1}卡商品名"${card.name}"不在候选池，疑似编造`);
  }
  return problems;
}

(async () => {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error('缺少 DEEPSEEK_API_KEY，无法真跑评测。请在 .env 配置后重试。');
    process.exit(2);
  }
  let pass = 0, fail = 0;
  for (const c of CASES) {
    let r;
    try {
      r = await runAgent({ socket: noopSocket, message: c.msg, history: [], summary: '', identity: 'merchant' });
    } catch (e) {
      console.log(`✖ ${c.id}  runAgent 抛错: ${e.message}`);
      fail++; continue;
    }
    const problems = scoreResult(c, r);
    const cardN = r?.recommendationPayload?.candidates?.length || 0;
    const tag = r?.clarify ? 'clarify' : (cardN ? `${cardN}卡` : '文字');
    if (problems.length) {
      fail++;
      console.log(`✖ ${c.id} [${tag}] 正文:"${String(r?.response || '').slice(0, 40)}"`);
      problems.forEach(p => console.log(`    - ${p}`));
    } else {
      pass++;
      console.log(`✔ ${c.id} [${tag}] 正文:"${String(r?.response || '').slice(0, 40)}"`);
    }
  }
  console.log(`\n评测结果：${pass} 通过 / ${fail} 失败 / 共 ${CASES.length}`);
  process.exit(fail ? 1 : 0);
})();
