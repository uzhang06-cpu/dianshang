const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateAnswerQuality,
  evaluateOperability,
  evaluateConsultantTone,
  evaluateAccuracy,
} = require('../services/answer-quality');

test('可操作建议：动作、对象和验证时点齐全', () => {
  const result = evaluateOperability({
    response: '- 先优化 SKU-PHONE-001 的主图和影像卖点，3天后复看点击率。\n- 同步检查该 SKU 的退款率，7天后根据变化决定是否调整价格。',
    perception: { scenario: '经营诊断' },
  });
  assert.ok(result.score >= 8);
  assert.equal(result.issues.length, 0);
});

test('泛泛而谈的建议被判为不可操作', () => {
  const result = evaluateOperability({ response: '建议优化经营策略，提升用户体验。' });
  assert.ok(result.score < 7);
  assert.ok(result.issues.some(x => x.includes('动作') || x.includes('对象') || x.includes('时点')));
});

test('商品卡的 action 字段可补足选品操作性', () => {
  const result = evaluateOperability({
    response: '筛了三款候选。',
    recommendationPayload: { candidates: [{ action: '先试销10件，7天后复看转化率' }, { action: '核验渠道后小批采购' }] },
  });
  assert.ok(result.score >= 8);
});

test('真人顾问语气：自然建议加分，AI模板和命令式扣分', () => {
  const good = evaluateConsultantTone({ response: '结合你当前的价格带，建议可以先试销这款，3天后再复看转化。' });
  const bad = evaluateConsultantTone({ response: '作为AI助手，很高兴为您服务。首先你必须立刻下单，保证爆单。' });
  assert.ok(good.score >= 8);
  assert.ok(bad.score < 6);
  assert.ok(bad.issues.length >= 1);
});

test('准确性：数字可回指证据得高分，虚构数字扣分', () => {
  const evidence = [{ source: 'metrics', data: { refundRate: 0.083, gmv: 428860 } }];
  const good = evaluateAccuracy({ response: '整体退款率8.3%，建议先核验售后原因。', evidence });
  const bad = evaluateAccuracy({ response: '整体退款率12%，保证下周可以降到1%。', evidence });
  assert.ok(good.score >= 8);
  assert.ok(bad.score < 7);
  assert.ok(bad.issues.length >= 1);
});

test('三维总评需要三个维度都达到底线才通过', () => {
  const good = evaluateAnswerQuality({
    response: '- 建议先检查 SKU-PHONE-001 的退款率8.3%，3天后复看。\n- 可以再优化商品页主图，7天后比较转化率。',
    evidence: [{ data: { refundRate: 0.083 } }],
  });
  const bad = evaluateAnswerQuality({ response: '作为AI助手，建议优化一下。保证爆单。' });
  assert.equal(good.passed, true);
  assert.equal(bad.passed, false);
});
