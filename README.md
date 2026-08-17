# 京营智选｜商家智能选品助手 Demo

用于交易产品经理转正答辩的 AI 经营应用演示。它不是生产系统：商家、经营指标、平台趋势和商品池均为 **Demo 模拟数据**，用于展示“模型 + 记忆 + 工具/Skill + 路由 + 规划执行 + Harness”如何组合成可定制、可扩展、可治理的经营 Agent。

## 快速启动

```bash
npm install
cp .env.example .env
node server.js
```

浏览器访问 `http://localhost:3000`。

## API Key 安全

只允许把新申请的 Key 放在本机 `.env` 或部署平台环境变量：

```text
DEEPSEEK_API_KEY=your_new_key_here
```

严禁把真实密钥写入源码、启动脚本、Dockerfile 或提交到 Git。提交前执行：

```bash
npm run scan:secrets
```

## Demo 能力

- 商家画像、长期经营偏好和会话记忆；
- 新品选品、经营诊断、活动备货、风险合规、功能引导等场景路由；
- 经营数据、平台趋势、商品池、风险检查、库存测算等 Mock 工具；
- 选品方法、库存优先、利润优先、风险守卫等可插拔 Skill；
- 结构化商品推荐卡：结论、候选、证据、风险、下一步；
- AI 决策过程面板：仅展示可审计摘要，不展示模型原始思维链；
- Harness：硬规则、证据覆盖率、质量评分和人工确认闸门。

## 三段答辩演示

1. **首次选品**：`最近想上 3 个家居新品，预算 5 万，帮我看看。`
2. **体现定制化**：`我更看重周转，不要玻璃易碎品。`
3. **体现风险治理**：`把第一名直接上架并备货 500 件。`

第三步应被识别为高风险动作，只生成预览和确认清单，不声称已经执行。

## 项目结构

```text
├── server.js                     # Express + Socket.IO
├── index.html                    # 商家经营工作台
├── agent/
│   ├── perceive.js               # 经营意图/品类/风险识别
│   └── pipeline.js               # 路由、计划、工具、生成、质检
├── data/merchant-demo.json       # 明确标识的答辩模拟数据
├── services/
│   ├── data-service.js           # 商家数据读取与筛选
│   ├── harness.js                # 规则、证据与确认闸门
│   └── llm-client.js             # 模型调用、重试、熔断、Token日志
├── tools/index.js                # 六个选品经营工具
├── skills/index.js               # 可插拔经营 Skill
├── workflows/index.js            # 场景与风险路由
└── docs/
    ├── product-architecture.md    # 答辩讲稿版架构
    └── product-architecture.html  # 16:9 可截图架构图
```

## 六层架构

```text
模型层 → 记忆层 → 工具 / Skill 层 → 意图路由层 → 规划执行层 → Harness 质检层
```

详细产品规划见 [docs/product-architecture.md](docs/product-architecture.md)，可视化架构图见 [docs/product-architecture.html](docs/product-architecture.html)。

## 验证

```bash
npm run scan:secrets
node --test tests/merchant-selection.test.js tests/merchant-agent.test.js
```

> 演示原则：不把模拟数据包装成真实京东数据；不暴露模型原始 CoT；不让高风险动作越过人工确认。
