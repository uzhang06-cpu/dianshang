/** 商家选品 Demo 技能注册表。技能只增强 Prompt，不替代工具数据与人工决策。 */
const { Router } = require('express');
const router = Router();

function textOf(ctx) {
  return `${ctx.message || ''} ${ctx.perception?.scenario || ''} ${ctx.plan?.goal || ''}`.toLowerCase();
}
function includesAny(ctx, words) { return words.some(word => textOf(ctx).includes(word)); }

const SKILLS = [
  {
    name: 'merchant_tutorial', label: '商家选品教程',
    description: '首次使用、帮助或流程咨询时，说明 Demo 选品步骤与数据边界。', enabled: true,
    trigger: ctx => includesAny(ctx, ['怎么用', '如何用', '教程', '帮助', '流程', '新手', '首次']),
    preprocess: async () => ({ systemAppend: `
[商家选品教程技能]
这是商家选品 Demo，所有画像、指标、趋势、商品和结论都是模拟数据。按“读取画像与经营指标 → 查看趋势 → 筛选商品池 → 风险检查 → 估算备货”引导用户；一次只追问必要条件，并明确结果不可直接用于真实采购。` })
  },
  {
    name: 'inventory_first', label: '库存优先选品',
    description: '用户关注库存、现金占用、周转或试销时，优先控制备货风险。', enabled: true,
    trigger: ctx => includesAny(ctx, ['库存', '周转', '备货', '压货', '现金流', '试销', '起订量']),
    preprocess: async () => ({ systemAppend: `
[库存优先技能]
优先关注起订量、交期、可售库存、月销估算和库存周转。先用 search_product_pool 排除高风险与长交期商品，再对入围商品调用 estimate_stock_plan。建议小批量试销，不把 Demo 月销当作销量承诺。` })
  },
  {
    name: 'profit_first', label: '利润优先选品',
    description: '用户关注利润、毛利或价格带时，以毛利和竞争度为核心排序。', enabled: true,
    trigger: ctx => includesAny(ctx, ['利润', '毛利', '赚钱', '收益', '价格带', '成本']),
    preprocess: async () => ({ systemAppend: `
[利润优先技能]
结合商家核心价格带和最低毛利偏好筛选，重点比较模拟毛利率、销量、竞争度与采购成本；不得只按毛利率排序，必须提示履约、投放、售后等未计成本。` })
  },
  {
    name: 'risk_guard', label: '选品风险守卫',
    description: '涉及上架、采购、合规或高风险商品时，强制风险检查和人工核验提醒。', enabled: true,
    trigger: ctx => includesAny(ctx, ['风险', '合规', '侵权', '认证', '上架', '采购', '食品', '电子', '玻璃', '香薰']),
    preprocess: async () => ({ systemAppend: `
[风险守卫技能]
任何确定性推荐前，对候选商品调用 check_product_risk。高风险结论只能表述为“需人工核验”，不得声称通过真实法务、质检或平台审核；食品接触材料、电子认证、知识产权和易碎物流需单独提示。` })
  },
  {
    name: 'new_product_selection', label: '新品综合选品',
    description: '新品、选款、推荐和候选商品场景下执行综合选品流程。', enabled: true,
    trigger: ctx => includesAny(ctx, ['新品', '选品', '选款', '推荐商品', '卖什么', '候选商品']),
    preprocess: async () => ({ systemAppend: `
[新品综合选品技能]
先调用 get_merchant_profile、get_business_metrics、get_platform_trends 建立依据，再用 search_product_pool 形成 3-5 个候选；逐项解释需求、利润、竞争、供应和风险，必要时调用风险与备货工具。清晰标注所有数据均为 Demo 模拟，不虚构实时平台数据。` })
  }
];

async function applySkills(context) {
  const triggered = SKILLS.filter(skill => skill.enabled && skill.trigger && skill.trigger(context));
  let systemAppend = '';
  let userAppend = '';
  for (const skill of triggered) {
    if (!skill.preprocess) continue;
    const result = await skill.preprocess(context) || {};
    if (result.systemAppend) systemAppend += `\n${result.systemAppend}`;
    if (result.userAppend) userAppend += `\n${result.userAppend}`;
  }
  return { systemAppend, userAppend, triggeredSkills: triggered.map(skill => skill.name) };
}

async function postprocessReply(reply, context) {
  let result = reply;
  const triggered = SKILLS.filter(skill => skill.enabled && skill.trigger && skill.trigger(context) && skill.postprocess);
  for (const skill of triggered) result = await skill.postprocess(result, context);
  return result;
}

router.get('/', (req, res) => res.json(SKILLS.map(({ trigger, preprocess, postprocess, ...rest }) => rest)));
router.get('/:name', (req, res) => {
  const skill = SKILLS.find(item => item.name === req.params.name);
  if (!skill) return res.status(404).json({ error: '技能不存在' });
  const { trigger, preprocess, postprocess, ...rest } = skill;
  res.json(rest);
});
router.patch('/:name', (req, res) => {
  const skill = SKILLS.find(item => item.name === req.params.name);
  if (!skill) return res.status(404).json({ error: '技能不存在' });
  if (typeof req.body.enabled === 'boolean') skill.enabled = req.body.enabled;
  if (typeof req.body.description === 'string' && req.body.description.trim()) skill.description = req.body.description.trim();
  res.json({ message: '更新成功', name: skill.name, enabled: skill.enabled });
});

module.exports = { SKILLS, applySkills, postprocessReply, router };
