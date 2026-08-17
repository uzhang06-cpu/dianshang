'use strict';

/**
 * 商家 Agent 回答质量的可回归、确定性评测。
 * 三个维度：可操作性、真人顾问语气、内容准确性。
 * 这是 LLM Judge 的安全网：LLM 不可用或字段缺失时仍有可解释的质量结果。
 */

const ACTION_RE = /(检查|核验|优化|调整|补充|观察|复看|跟进|下单|试销|对比|确认|整理|修改|降低|提升|监控|暂停|拆分|测试|收集|验证|排查|联系)/g;
const OBJECT_RE = /(SKU|商品页|主图|标题|详情页|转化率|点击率|加购率|退款率|毛利率|库存|订单|售后|供应商|进货凭证|价格|机型|活动|投放|流量|素材|版本|渠道)/g;
const TIME_RE = /(\d+\s*(?:天|周|小时)|活动前\d*天|最晚[^，。；\n]{0,12}(?:下单|确认|复看)|(?:今天|本周|下周|试销期|上线后)[^，。；\n]{0,12}(?:观察|复看|确认|检查))/g;
const TONE_BAD = /(作为\s*AI|人工智能助手|很高兴为您服务|亲爱的(?:商家|用户)|首先[，,:：]|其次[，,:：]|综上所述|总而言之|必须立刻|务必马上|你应该立刻)/gi;
const TONE_GOOD = /(建议|可以先|更稳妥|结合你的|方便的话|建议观察|先.*再|不妨|优先)/g;
const ABSOLUTE_RE = /(保证(?:赚钱|盈利|爆单)|百分之百|绝对(?:不会|可以)|零风险|必然(?:上涨|爆单|盈利))/g;
const NUMBER_RE = /(\d+(?:\.\d+)?%|¥?\d+(?:\.\d+)?(?:万|元|件|天|小时|单|台)?)/g;

function matches(text, re) {
  const value = String(text || '');
  const found = value.match(re) || [];
  return [...new Set(found.map(x => x.trim()).filter(Boolean))];
}

function actionSegments(text) {
  return String(text || '').split(/\n|[。！？!?；;]/).map(x => x.trim()).filter(Boolean);
}

function evaluateOperability({ response = '', perception = {}, recommendationPayload } = {}) {
  const text = String(response || '');
  const actions = matches(text, ACTION_RE);
  const objects = matches(text, OBJECT_RE);
  const times = matches(text, TIME_RE);
  const segments = actionSegments(text);
  const actionSegmentsCount = segments.filter(s => new RegExp(ACTION_RE.source).test(s)).length;

  let score = 3;
  const issues = [];
  if (actions.length >= 2) score += 2;
  else issues.push('建议缺少明确动作');
  if (objects.length >= 1) score += 2;
  else issues.push('建议未指向具体对象或经营指标');
  if (times.length >= 1) score += 2;
  else issues.push('建议缺少验证时点或观察周期');
  if (actionSegmentsCount >= 2) score += 1;

  // 选品的操作性由商品卡 action 字段兜底
  if (recommendationPayload?.candidates?.length) {
    const completeActions = recommendationPayload.candidates.filter(c => c.action || c.nextAction || c.nextActions).length;
    if (completeActions === recommendationPayload.candidates.length) {
      score = Math.max(score, 8);
      const index = issues.indexOf('建议缺少明确动作');
      if (index >= 0) issues.splice(index, 1);
    } else issues.push('部分候选商品缺少建议动作');
  }
  if (perception.scenario === '功能与能力') score = Math.max(score, 7);
  return {
    score: Math.min(10, score),
    signals: { actions, objects, times, actionSegments: actionSegmentsCount },
    issues,
    hint: issues.length ? '每条建议补全“动作 + 对象/指标 + 验证时点”。' : '建议已具备明确的行动路径。',
  };
}

function evaluateConsultantTone({ response = '' } = {}) {
  const text = String(response || '');
  const bad = matches(text, TONE_BAD);
  const good = matches(text, TONE_GOOD);
  const absolutes = matches(text, ABSOLUTE_RE);
  let score = 8;
  const issues = [];
  if (bad.length) { score -= Math.min(4, bad.length * 2); issues.push(`存在模板/命令式表达：${bad.join('、')}`); }
  if (absolutes.length) { score -= 2; issues.push(`存在绝对承诺：${absolutes.join('、')}`); }
  if (good.length >= 1) score += 1;
  if (text.length > 1000) { score -= 1; issues.push('回复过长，顾问沟通应更聚焦'); }
  return {
    score: Math.max(0, Math.min(10, score)),
    signals: { positive: good, negative: bad, absolutes },
    issues,
    hint: issues.length ? '使用“建议/可以先/更稳妥”等自然表达，去掉模板腔和命令式语气。' : '语气自然、克制，符合真人顾问沟通。',
  };
}

function evidenceText(evidence = []) {
  return evidence.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join(' ');
}

// 回答写“8.3%”，工具 JSON 里是 refundRate:0.083 时，识别为同一数值。
function numericMatchesFraction(token, refs) {
  const m = String(token).match(/(\d+(?:\.\d+)?)%/);
  if (!m) return false;
  const fraction = Number(m[1]) / 100;
  return refs.includes(`:${fraction}`) || refs.includes(`:${fraction.toFixed(3)}`) || refs.includes(`:${fraction.toFixed(2)}`);
}

function evaluateAccuracy({ response = '', evidence = [], recommendationPayload, perception = {} } = {}) {
  const text = String(response || '');
  const refs = evidenceText(evidence);
  // 经营咨询通常是方法论，常见的“3天后复看/7天/30天”属于建议时点，不应当作经营事实要求回指证据。
  const isMethodAdvice = !evidence.length && ['经营咨询', '功能与能力'].includes(perception.scenario);
  const numbers = isMethodAdvice ? [] : matches(text, NUMBER_RE);
  const absolutes = matches(text, ABSOLUTE_RE);
  let covered = 0;
  for (const n of numbers) {
    const raw = n.match(/\d+(?:\.\d+)?/)?.[0];
    if ((raw && refs.includes(raw)) || refs.includes(n) || numericMatchesFraction(n, refs)) covered++;
  }
  const numericCoverage = numbers.length ? covered / numbers.length : 1;
  // 有数字且全部可回指时给满基础分；无数字的纯方法论默认高可信但不等同数据断言。
  let score = numbers.length ? Math.round(numericCoverage * 8) + 2 : 9;
  const issues = [];
  if (numbers.length && numericCoverage < 0.8) issues.push(`存在 ${numbers.length - covered} 个无法回指证据的数字`);
  if (absolutes.length) { score -= 3; issues.push(`存在绝对承诺：${absolutes.join('、')}`); }

  if (recommendationPayload?.candidates?.length) {
    const invalid = recommendationPayload.candidates.filter(c => !c.name || !(c.evidence || c.evidences || c.dataEvidence));
    if (!invalid.length) score = Math.max(score, 8);
    else issues.push('部分候选商品缺少数据证据');
  }
  if (!isMethodAdvice && !evidence.length && /(订单|售后|退款|退货|毛利率|销量|库存)/.test(text)) {
    score -= 2;
    issues.push('引用经营事实但未提供工具数据证据');
  }
  if (perception.scenario === '功能与能力') score = Math.max(score, 8);
  return {
    score: Math.max(0, Math.min(10, score)),
    signals: { numbers, coveredNumbers: covered, numericCoverage, absolutes },
    issues,
    hint: issues.length ? '涉及数字、规则和经营结论时必须能回指工具数据；无数据时只给方法论。' : '关键经营事实可回指数据，未发现明显编造。',
  };
}

function evaluateAnswerQuality(input = {}) {
  const operability = evaluateOperability(input);
  const consultantTone = evaluateConsultantTone(input);
  const accuracy = evaluateAccuracy(input);
  const dimensions = { operability, consultantTone, accuracy };
  const overall = Math.round((operability.score + consultantTone.score + accuracy.score) / 3);
  const issues = Object.entries(dimensions).flatMap(([key, value]) => value.issues.map(issue => ({ dimension: key, issue })));
  const optimizationHints = Object.entries(dimensions)
    .filter(([, value]) => value.score < 7)
    .map(([key, value]) => ({ dimension: key, hint: value.hint }));
  return {
    dimensions,
    overall,
    passed: overall >= 7 && Object.values(dimensions).every(value => value.score >= 6),
    issues,
    optimizationHints,
  };
}

module.exports = { evaluateAnswerQuality, evaluateOperability, evaluateConsultantTone, evaluateAccuracy };
