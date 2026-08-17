#!/usr/bin/env node
/** 本地测试环境：启动临时内存 MongoDB，再启动正式 server.js。关闭进程后测试数据库自动销毁。 */
const { MongoMemoryServer } = require('mongodb-memory-server');
const crypto = require('crypto');

(async () => {
  // 内存 Mongo 偶发 10s 内起不来（上个实例未完全释放）→ 重试几次，每次拉长超时
  let mongo;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
      break;
    } catch (err) {
      console.error(`[LocalTest] Mongo 第 ${attempt} 次启动失败：${err.message}`);
      if (attempt === 4) throw err;
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  process.env.MONGODB_URI = mongo.getUri('merchant_agent_demo');
  process.env.JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
  process.env.PORT = process.env.PORT || '3000';
  process.env.PRODUCT_NAME = process.env.PRODUCT_NAME || '京营智选';

  const stop = async () => {
    try { await mongo.stop(); } finally { process.exit(0); }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  require('../server');
})().catch(err => {
  console.error('[LocalTest] 启动失败:', err);
  process.exit(1);
});
