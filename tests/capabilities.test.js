'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CAPABILITIES, BOUNDARIES, isCapabilityQuestion, buildCapabilityResponse } = require('../config/capabilities');
const { TOOLS } = require('../tools');

test('能力清单仅引用真实注册工具', () => {
  const names = new Set(TOOLS.map(tool => tool.name));
  for (const capability of CAPABILITIES) {
    for (const tool of capability.tools) assert.ok(names.has(tool), `${capability.id} 引用了不存在工具 ${tool}`);
  }
});

test('能力问题稳定命中确定性通道', () => {
  const prompts = ['你能做什么', '你是谁', '有什么功能', '支持哪些任务', '可以帮我什么'];
  for (const prompt of prompts) assert.equal(isCapabilityQuestion(prompt), true);
  assert.equal(isCapabilityQuestion('帮我推荐一款手机'), false);
});

test('能力响应列出能力与真实边界', () => {
  const response = buildCapabilityResponse();
  for (const capability of CAPABILITIES) assert.match(response, new RegExp(capability.label));
  for (const boundary of BOUNDARIES) assert.match(response, new RegExp(boundary.slice(0, 12)));
  assert.match(response, /不能连接真实京东后台/);
});
