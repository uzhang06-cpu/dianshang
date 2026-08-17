'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectWorkflow, WORKFLOWS } = require('../workflows');
const Harness = require('../services/harness');
const { defaultToolsFor, buildRecommendationPayload, sanitizePublicData } = require('../agent/pipeline');

test('多场景工作流路由', () => {
  assert.ok(WORKFLOWS.length >= 5);
  assert.equal(selectWorkflow({ scenario: '新品选品' }).workflow.name, 'product_selection_flow');
  assert.equal(selectWorkflow({ scenario: '经营诊断' }).workflow.name, 'operations_diagnosis_flow');
  assert.equal(selectWorkflow({ scenario: '活动备货' }).workflow.name, 'stocking_flow');
  assert.equal(selectWorkflow({ scenario: '风险合规' }).workflow.name, 'compliance_flow');
  // 兜底到经营咨询
  assert.equal(selectWorkflow({ scenario: '经营咨询' }).workflow.name, 'merchant_qa_flow');
  assert.equal(selectWorkflow({ scenario: '未知场景' }).workflow.name, 'merchant_qa_flow');
});

test('选品默认工具：画像 + 趋势 + 候选池；诊断走指标', () => {
  assert.deepEqual(defaultToolsFor({ scenario: '新品选品' }), [
    'get_merchant_profile', 'get_platform_trends', 'search_product_pool',
  ]);
  assert.deepEqual(defaultToolsFor({ scenario: '经营诊断' }), [
    'get_merchant_profile', 'get_business_metrics',
  ]);
  assert.deepEqual(defaultToolsFor({ scenario: '经营咨询' }), []);
});

test('Harness 计算证据覆盖率', () => {
  const result = Harness.scoreEvidenceCoverage({ response: '趋势分92，毛利率12.8%', evidence: ['趋势分92，毛利率12.8%'] });
  assert.equal(result.score, 1);
});

test('复杂选品构造 recommendationPayload（LLM 空返回时用候选池兜底出3卡）', () => {
  const products = [
    { productId: 'P-PHONE-001', name: '星河 S9', grossMarginRate: 0.128, trendScore: 92, estimatedMonthlySales: 38, competitionIndex: 66, availableStock: 120, minimumOrderQuantity: 10, returnRisk: 'low', riskTags: [] },
    { productId: 'P-PHONE-003', name: '轻畅 Note 5', grossMarginRate: 0.129, trendScore: 86, estimatedMonthlySales: 46, competitionIndex: 62, availableStock: 150, minimumOrderQuantity: 15, returnRisk: 'low', riskTags: [] },
    { productId: 'P-PHONE-002', name: '曜影 Pro', grossMarginRate: 0.108, trendScore: 89, estimatedMonthlySales: 24, competitionIndex: 78, availableStock: 80, minimumOrderQuantity: 10, returnRisk: 'medium', riskTags: ['高客单价退换'] },
  ];
  const payload = buildRecommendationPayload({
    perception: { scenario: '新品选品' }, response: '结合你的店铺筛了这3款供你对比：',
    toolsUsed: [{ toolName: 'search_product_pool', success: true, result: { isDemo: true, products } }],
  });
  assert.deepEqual(Object.keys(payload), ['summary', 'candidates', 'evidence', 'risks', 'nextActions']);
  assert.equal(payload.candidates.length, 3);
  const c = payload.candidates[0];
  assert.ok(['name', 'opportunityScore', 'reason', 'evidence', 'risk', 'action'].every(k => k in c));
});

test('LLM 正常返回 JSON 时最多保留 3 张卡', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ name: `机型${i}`, opportunityScore: 90 - i, reason: 'r', evidence: 'e', risk: '低风险', action: 'a' }));
  const payload = buildRecommendationPayload({
    perception: { scenario: '新品选品' },
    response: '筛了几款：\n```json\n' + JSON.stringify({ recommendationPayload: { summary: 's', candidates: many } }) + '\n```',
    toolsUsed: [],
  });
  assert.equal(payload.candidates.length, 3);
});

test('公开事件清除 prompt/raw/CoT 字段', () => {
  const value = sanitizePublicData({ prompt: 'secret', raw: {}, chainOfThought: 'hidden', route: { name: 'safe' } });
  assert.deepEqual(value, { route: { name: 'safe' } });
});
