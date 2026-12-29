import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { root, isRuntimeSource } from '../scripts/mac-bundle.mjs';

const config = JSON.parse(readFileSync(join(root, 'package.json'))).build;

test('Mac 快速同步与构建覆盖桌面入口、平台模块和前端运行文件', () => {
  for (const base of ['desktop', 'server', 'web']) {
    for (const name of readdirSync(join(root, base), { recursive: true })) {
      const rel = base + '/' + name.replaceAll('\\', '/');
      if (!/\.(c?js|html|css)$/.test(rel) || ['desktop/_e2e.cjs', 'server/danmaku/probe.js'].includes(rel)) continue;
      assert.ok(isRuntimeSource(rel), rel);
    }
  }
});

test('Mac 构建与同步不携带预置房间、账号、诊断文件或调试入口', () => {
  for (const file of ['seed/rooms.json', 'desktop/_e2e.cjs', 'server/danmaku/probe.js',
    'desktop/accounts.json', 'data/prefs.json', 'web/diagnostics.jsonl', 'web/.env', 'web/app.js.map',
    '.build/debug.cjs', 'scripts/bench.mjs', 'package.json']) {
    assert.equal(isRuntimeSource(file), false, file);
  }
  assert.equal(config.mac.identity, '-');
  assert.equal(config.mac.notarize, false);
  // 独立的 files 组只含排除项时，打包器可能补入全目录通配符。
  assert.deepEqual(config.mac.files.filter(p => !p.startsWith('!')), ['package.json']);
});
