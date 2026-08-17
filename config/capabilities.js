'use strict';

const CAPABILITIES = [
  {
    id: 'new-product-selection', label: '新品选品',
    description: '结合店内商品结构、价格带、趋势、供货与风险，筛选值得引入的手机新品或补位机型。',
    tools: ['get_merchant_profile', 'get_business_metrics', 'get_platform_trends', 'search_product_pool', 'check_product_risk'],
    inputs: ['目标价格带', '预算或首批数量', '优先目标（周转/毛利/风险）'],
    outputs: ['候选机型排序', '推荐依据', '风险提示', '试销建议'],
  },
  {
    id: 'operations-diagnosis', label: '经营诊断',
    description: '从销量、毛利、库存、订单履约和售后问题定位需优先处理的 SKU。',
    tools: ['get_merchant_profile', 'get_business_metrics'],
    inputs: ['关注的机型或经营问题'],
    outputs: ['异常定位', '证据摘要', '优先行动清单'],
  },
  {
    id: 'campaign-stocking', label: '活动备货',
    description: '按活动周期、销量基线、现货、在途和交期生成悲观、基准、乐观三档备货建议。',
    tools: ['get_business_metrics', 'estimate_stock_plan', 'check_product_risk'],
    inputs: ['SKU', '活动天数', '活动目标或放大系数'],
    outputs: ['备货数量', '资金占用', '缺货/积压风险', '待确认清单'],
  },
  {
    id: 'risk-compliance', label: '风险合规',
    description: '检查渠道授权、区域版本、翻新披露、售后、低毛利和供应风险。',
    tools: ['check_product_risk', 'get_business_metrics'],
    inputs: ['SKU 或候选机型'],
    outputs: ['风险等级', '命中规则', '核验材料和处置建议'],
  },
  {
    id: 'feature-guide', label: 'Demo 功能引导',
    description: '说明本 Demo 中已有的分析、画像和确认入口，不虚构生产后台菜单路径。',
    tools: [],
    inputs: ['功能问题'],
    outputs: ['实际可用能力', 'Demo 使用步骤', '能力边界'],
  },
  {
    id: 'general-merchant-qa', label: '通用经营问答',
    description: '回答手机经营方法论；没有数据依据时只给方法和信息缺口，不虚构具体经营数字。',
    tools: [],
    inputs: ['经营问题'],
    outputs: ['方法建议', '建议补充的信息'],
  },
];

const BOUNDARIES = [
  '所有店铺、商品、订单、售后、趋势和规则均为 Demo 模拟数据，不代表真实平台或商家。',
  '可以查询、分析、生成建议和待确认方案；不能连接真实京东后台，也不能真实采购、调价、上架、下架或报名活动。',
  '涉及采购、调价、发布等高风险动作时，只提供预览和人工确认清单。',
];

function isCapabilityQuestion(text) {
  return /你(能|可以|会)做什么|有什么功能|支持哪些|能帮我什么|可以帮我什么|你是谁|能力范围|怎么使用这个demo/i.test(String(text || ''));
}

function buildCapabilityResponse() {
  const lines = ['我目前能在这个手机数码店 Demo 里做：'];
  for (const item of CAPABILITIES) lines.push(`- **${item.label}**：${item.description}`);
  lines.push('\n**当前边界**：');
  for (const boundary of BOUNDARIES) lines.push(`- ${boundary}`);
  lines.push('\n你可以直接试试：`帮我推荐3000元左右的走量机`、`为什么M-DEMO-SKU-201卖不动`、`618给M-DEMO-SKU-101备货14天`。');
  return lines.join('\n');
}

module.exports = { CAPABILITIES, BOUNDARIES, isCapabilityQuestion, buildCapabilityResponse };
