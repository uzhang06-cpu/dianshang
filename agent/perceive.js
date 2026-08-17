'use strict';

// 以选品为核心能力的多场景商家 Agent 感知层：启发式路由，低延迟、不反问过度。
const SCENARIOS = ['新品选品', '经营诊断', '活动备货', '风险合规', '功能与能力', '经营咨询'];
const CATEGORIES = ['手机通讯', '其他', '未知'];

// 场景关键词（按优先级从具体到宽泛）
const SCENARIO_KEYWORDS = {
  功能与能力: [/你能做什么|你会做什么|有什么功能|支持哪些|能帮我(做)?什么|你是谁|能力范围|怎么用这个|你能干嘛/],
  风险合规: [/合规|违规|侵权|资质|假货|翻新|水货|非国行|海外版|审核|处罚|下架风险|禁售|风险检查|能不能上架|保修风险|版本风险/],
  活动备货: [/备货|补货|大促|618|双11|双十一|活动.*货|囤货|库存.*够|要备多少/],
  经营诊断: [/为什么.*(卖不动|不好卖|没销量|下滑|下降)|卖不动|滞销|诊断|复盘|转化率|退款率|退货率|动销|哪款有问题|经营.*分析|数据.*分析/],
  新品选品: [/选品|上新|补一?款|补个|卖什么|进什么货|进货|推荐.*(机型|手机|商品|配件|款)|值得.*(上|进|卖|入)|找.*(机型|货|商品|款)|有什么.*(机型|货|好卖)|机会款|潜力款/],
};

function parsePriceBand(text) {
  const s = String(text || '');
  let m = s.match(/(\d{3,5})\s*元?\s*(左右|上下|附近)/);
  if (m) { const v = Number(m[1]); return { min: Math.round(v * 0.8), max: Math.round(v * 1.2) }; }
  m = s.match(/(\d{3,5})\s*(?:-|~|到|至)\s*(\d{3,5})/);
  if (m) return { min: Number(m[1]), max: Number(m[2]) };
  m = s.match(/(\d{3,5})\s*元?\s*(以内|以下|以下的|封顶)/);
  if (m) return { min: 0, max: Number(m[1]) };
  m = s.match(/(\d{3,5})\s*元?\s*(以上|起)/);
  if (m) return { min: Number(m[1]), max: 999999 };
  if (/入门|千元|便宜|低价/.test(s)) return { min: 500, max: 2000 };
  if (/中端|中高端/.test(s)) return { min: 2000, max: 3500 };
  if (/高端|旗舰/.test(s)) return { min: 3500, max: 6000 };
  if (/不限|都行|随便|看机会|看情况/.test(s)) return { min: 0, max: 999999 };
  return null;
}

function parsePriority(text) {
  const s = String(text || '');
  const p = [];
  if (/周转|走量|好卖|快销|动销/.test(s)) p.push('高周转');
  if (/毛利|利润|赚钱|挣钱/.test(s)) p.push('高毛利');
  if (/低风险|低售后|少售后|稳|靠谱|质保|正品/.test(s)) p.push('低风险');
  if (/配件|周边/.test(s)) p.push('配件');
  return p;
}

function parseExclude(text) {
  const s = String(text || '');
  const ex = [];
  if (/不要|别|排除|避免|除了/.test(s)) {
    if (/海外版|非国行|水货/.test(s)) ex.push('海外版/非国行');
    if (/翻新|二手/.test(s)) ex.push('翻新机');
    if (/折叠/.test(s)) ex.push('折叠屏');
    if (/高价|贵/.test(s)) ex.push('高客单');
  }
  return ex;
}

function classifyScenario(text) {
  for (const [scenario, patterns] of Object.entries(SCENARIO_KEYWORDS)) {
    if (patterns.some(re => re.test(text))) return scenario;
  }
  return '经营咨询'; // 兜底：通用经营问答，不怼回、正常答
}

function historyPriceBand(history) {
  const recent = Array.isArray(history) ? history.slice(-6) : [];
  for (let i = recent.length - 1; i >= 0; i--) {
    if (recent[i].role !== 'user') continue;
    const pb = parsePriceBand(recent[i].content);
    if (pb) return pb;
  }
  return null;
}

function heuristicPerceive(message, history = []) {
  const text = String(message || '');
  let scenario = classifyScenario(text);
  const priceBand = parsePriceBand(text) || historyPriceBand(history);
  const priorities = parsePriority(text);
  const exclude = parseExclude(text);
  const wantsAccessory = /配件|耳机|充电|数据线|手表|手环|穿戴|保护壳|钢化膜|周边/.test(text);

  // 纠偏：给了价位段/排除项/走量偏好时，多数是在挑货 → 归选品；
  // 但明确问“风险/合规/能不能上架/怎么处理”时保留风险合规。
  const hasSelectionSignal = parsePriceBand(text) || exclude.length || priorities.some(p => ['高周转', '高毛利', '配件'].includes(p));
  const explicitRiskQuestion = /(风险|合规|能不能上架|可不可以上架|有哪些风险|怎么处理|处理路径|资质|审核)/.test(text);
  if ((scenario === '经营咨询' || scenario === '风险合规') && hasSelectionSignal && !explicitRiskQuestion) scenario = '新品选品';

  // 只在「新品选品且缺价位段（且非配件）」时弹可点选澄清；其他场景一律不反问
  let clarify = null;
  if (scenario === '新品选品' && !priceBand && !wantsAccessory) {
    clarify = {
      field: 'priceBand',
      question: '想补哪个价位段的手机？点一下就帮你筛：',
      options: ['1000-2000 入门', '2000-3500 中端', '3500-5000 高端', '不限，看机会'],
    };
  }

  return {
    scenario,
    category: /手机|机型|新机|旗舰|折叠屏|配件|耳机|手表|充电/.test(text) ? '手机通讯' : '未知',
    priceBand: priceBand || null,
    priorities,
    exclude,
    clarify,
    goal: text.replace(/[？?。！!]/g, '').trim().slice(0, 80),
    key_intents: priorities.length ? priorities : (priceBand ? ['按价位选品'] : [scenario]),
    summary: text.slice(0, 120),
    // 兼容旧字段
    riskLevel: scenario === '风险合规' ? 'medium' : 'low',
    businessUnit: 'Demo', constraints: [],
    emotion: '平静', emotion_intensity: 3, identity: '商家', urgency: '低',
    _source: 'heuristic',
  };
}

async function perceive({ message, summary, history }) {
  return heuristicPerceive(message, history);
}

module.exports = {
  perceive, heuristicPerceive, classifyScenario,
  parsePriceBand, parsePriority, parseExclude,
  SCENARIOS, CATEGORIES, SCENARIO_KEYWORDS,
};
