#!/usr/bin/env node
// 仅用于本地视觉预览：不接数据库、不调用模型、不提供业务 API。
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || 3000);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

http.createServer((req, res) => {
  const raw = req.url.split('?')[0];
  if (raw === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', apiKeyConfigured: true, schoolName: '京营智选', demoPreview: true }));
    return;
  }
  if (raw.startsWith('/socket.io/')) {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    res.end('window.io = window.io || function(){ return { on:function(){}, emit:function(){}, disconnect:function(){} }; };');
    return;
  }
  const rel = raw === '/' ? 'index.html' : decodeURIComponent(raw).replace(/^\/+/, '');
  const file = path.resolve(root, rel);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`Demo preview: http://localhost:${port}`));
