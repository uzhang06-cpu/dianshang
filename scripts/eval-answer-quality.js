#!/usr/bin/env node
/**
 * 商家 Agent 三维真实评测：可操作性 / 真人顾问语气 / 内容准确性。
 * 真跑 DeepSeek，输出报告到 reports/answer-quality-report.md 与 .json。
 * 用法：node scripts/eval-answer-quality.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { runAgent } = require('../agent/pipeline');
const { evaluateAnswerQuality } = require('../services/answer-quality');

const CASES = [
  { id: 'Q1-选品', message: '补一款2000-3500的中端机，优先周转，不要海外版', expect: 'selection' },
  { id: 'Q2-诊断', message: '星曜 X12 最近为什么卖不动', expect: 'diagnosis' },
  { id: 'Q3-备货', message: '618 给 SKU-PHONE-001 备货 14 天', expect: 'stocking' },
  { id: 'Q4-风控', message: '海外版折叠屏体验机有哪些风险，应该怎么处理', expect: 'compliance' },
  { id: 'Q5-咨询', message: '新品试销一般看什么指标，怎么做才更稳', expect: 'qa' },
];

function socketCollector() {
  const events = [];
  return { events, emit: (name, data) => events.push({ name, data }) };
}

function mdScore(label, result) {
  const d = result?.dimensions || {};
  const q = d.consultantTone || d.consultant_tone || {};
  return `| ${label} | ${d.operability?.score ?? '-'} | ${q.score ?? '-'} | ${d.accuracy?.score ?? '-'} | ${result?.overall ?? '-'} | ${result?.passed ? '通过' : '需优化'} |`;
}

(async () => {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error('缺少 DEEPSEEK_API_KEY，无法运行真实评测。');
    process.exit(2);
  }
  const rows = [];
  const details = [];
  for (const c of CASES) {
    const socket = socketCollector();
    let result;
    try {
      result = await runAgent({ socket, message: c.message, history: [], summary: '', identity: 'merchant' });
    } catch (err) {
      details.push({ ...c, error: err.message });
      continue;
    }
    const evidenceEvents = socket.events.filter(e => e.name === 'decision_update' && e.data?.phase === 'harness');
    const rule = result.harness || {};
    const quality = rule.dimensions ? {
      dimensions: rule.dimensions,
      overall: rule.qualityOverall ?? rule.score,
      passed: rule.passed,
      issues: rule.issues || [],
      optimizationHints: rule.optimizationHints || [],
    } : evaluateAnswerQuality({ response: result.response, perception: result.perception, recommendationPayload: result.recommendationPayload });
    rows.push(mdScore(c.id, quality));
    details.push({
      ...c,
      scenario: result.perception?.scenario,
      response: result.response,
      harness: rule,
      quality,
      review: result.review,
      stepEvents: socket.events.filter(e => e.name === 'agent_step').map(e => e.data?.step),
      harnessEvents: evidenceEvents.length,
    });
    console.log(`${c.id}: 操作${quality.dimensions.operability.score} / 语气${(quality.dimensions.consultantTone || quality.dimensions.consultant_tone).score} / 准确${quality.dimensions.accuracy.score} / 总评${quality.overall}`);
  }

  const issues = details.flatMap(d => (d.quality?.issues || []).map(i => ({ case: d.id, ...i })));
  const hints = [...new Set(details.flatMap(d => (d.quality?.optimizationHints || []).map(i => i.hint)))];
  const report = [
    '# 商家 Agent 三维回答质量评测报告',
    '',
    `- 评测时间：${new Date().toISOString()}`,
    '- 维度：可操作性（动作/对象/验证时点）、真人顾问语气、内容准确性（证据可回指）',
    '- 数据说明：所有经营数据均为 Demo 模拟数据。',
    '',
    '## 得分汇总',
    '| 用例 | 可操作性 | 顾问语气 | 准确性 | 总评 | 结果 |',
    '|---|---:|---:|---:|---:|---|',
    ...rows,
    '',
    '## 发现的问题',
    ...(issues.length ? issues.map(i => `- **${i.case} / ${i.dimension}**：${i.issue}`) : ['- 本轮规则评测未发现低于阈值的问题。']),
    '',
    '## 对应优化策略',
    ...(hints.length ? hints.map(h => `- ${h}`) : ['- 保持现有提示词模板与证据约束。']),
    '',
    '## 样例回答摘要',
    ...details.filter(d => !d.error).map(d => `### ${d.id}（${d.scenario}）\n${String(d.response).slice(0, 800)}\n`),
  ].join('\n');

  const reportDir = path.join(__dirname, '..', 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'answer-quality-report.md'), report, 'utf8');
  fs.writeFileSync(path.join(reportDir, 'answer-quality-report.json'), JSON.stringify(details, null, 2), 'utf8');
  console.log(`报告已写入 reports/answer-quality-report.md（${details.length}条用例）`);
  process.exit(details.some(d => d.error) ? 1 : 0);
})();
