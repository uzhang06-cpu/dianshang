#!/usr/bin/env node
process.env.NODE_ENV = 'test';
const { spawnSync } = require('child_process');
const path = require('path');
const tests = [
  'tests/merchant-selection.test.js',
  'tests/merchant-perceive.test.js',
  'tests/answer-quality.test.js',
  'tests/merchant-agent.test.js',
  'tests/capabilities.test.js',
  'tests/preference-memory.test.js',
  'tests/text-cleaner.test.js',
];
const result = spawnSync(process.execPath, ['--test', ...tests], {
  cwd: path.resolve(__dirname, '..'),
  stdio: 'inherit',
  env: process.env,
});
process.exit(result.status ?? 1);
