'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { heuristicPerceive, scoreKeywords, KEYWORDS } = require('../agent/perceive');

test('识别新品选品及扩展字段', () => {
  const result = heuristicPerceive('京喜美妆新品怎么选？预算不超过2万元');
  assert.equal(result.scenario, '新品选品');
  assert.equal(result.category, '美妆个护');
  assert.equal(result.businessUnit, '京喜');
  assert.ok(result.goal);
  assert.ok(result.constraints.length > 0);
  assert.ok(Array.isArray(result.missingInfo));
});

test('识别经营诊断', () => {
  assert.equal(heuristicPerceive('最近销量下降，帮我做经营诊断').scenario, '经营诊断');
});

test('识别活动备货为中风险', () => {
  const result = heuristicPerceive('双11活动要怎么备货，库存不超过500件');
  assert.equal(result.scenario, '活动备货');
  assert.equal(result.riskLevel, 'medium');
});

test('合规与外部动作强制高风险', () => {
  assert.equal(heuristicPerceive('这个商品是否违规').riskLevel, 'high');
  assert.equal(heuristicPerceive('直接帮我采购并发布').riskLevel, 'high');
});

test('识别功能引导和通用问答', () => {
  assert.equal(heuristicPerceive('商家后台功能入口在哪里').scenario, '功能引导');
  assert.equal(heuristicPerceive('怎么提高复购').scenario, '通用经营问答');
});

test('scoreKeywords 可统计场景命中', () => {
  const scores = scoreKeywords('新品选品和上新建议', KEYWORDS);
  assert.ok(scores['新品选品'] >= 2);
});
