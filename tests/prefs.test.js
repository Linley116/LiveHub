import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

async function fixture(t, initial = {}) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-prefs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  process.env.LIVEHUB_DATA_DIR = dir;
  const file = path.join(dir, 'prefs.json');
  await fs.writeFile(file, JSON.stringify(initial));
  // 独立模块实例模拟进程重启，强制重新读取磁盘。
  let n = 0;
  const reload = () => import(`../server/prefs.js?test=${path.basename(dir)}-${n++}`);
  return { dir, file, reload, prefs: await reload() };
}

for (const warm of [false, true]) {
  test(`偏好${warm ? '预读后' : '冷启动'}并发保存十个房间，重启后全部保留`, async t => {
    const { prefs, reload } = await fixture(t);
    if (warm) await prefs.listPrefs();
    const keys = Array.from({ length: 10 }, (_, i) => 'test:' + i);
    const results = await Promise.all(keys.map((key, i) => prefs.patchPrefs(key, { volume: i / 10 })));
    const saved = await (await reload()).listPrefs();
    assert.equal(Object.keys(saved).length, 10);
    assert.deepEqual(keys.map(key => saved[key]), results);
    assert.deepEqual(await prefs.listPrefs(), saved);
  });
}

test('同房间的并发补丁保留弹幕字段，超过 300 个房间淘汰最旧记录', async t => {
  const initial = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['old:' + i, { updatedAt: i }]));
  const { prefs, reload } = await fixture(t, initial);
  await Promise.all([
    prefs.patchPrefs('test:1', { volume: 0.7, danmaku: { speed: 8 } }),
    prefs.patchPrefs('test:1', { muted: true, danmaku: { opacity: 75 } }),
  ]);
  const saved = await (await reload()).listPrefs();
  assert.equal(Object.keys(saved).length, 300);
  assert.equal(saved['old:0'], undefined);
  assert.equal(saved['test:1'].volume, 0.7);
  assert.equal(saved['test:1'].muted, true);
  assert.deepEqual(saved['test:1'].danmaku, { speed: 8, opacity: 75 });
});

test('替换失败时保留原文件与缓存，清理临时文件并继续处理后续写入', async t => {
  const initial = { 'test:1': { volume: 0.4 } };
  const { prefs, file, dir, reload } = await fixture(t, initial);
  t.mock.method(fs, 'rename', async () => { throw Error('模拟替换失败'); }, { times: 1 });
  await assert.rejects(prefs.patchPrefs('test:1', { volume: 0.9 }), /模拟替换失败/);
  assert.deepEqual(await prefs.listPrefs(), initial);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), initial);
  assert.deepEqual(await fs.readdir(dir), ['prefs.json']);
  await prefs.patchPrefs('test:1', { muted: true });
  const saved = await (await reload()).getPrefs('test:1');
  assert.equal(saved.volume, 0.4);
  assert.equal(saved.muted, true);
});

test('偏好读取失败时不覆盖原文件，修复文件后可以重新保存', async t => {
  const { prefs, file } = await fixture(t);
  await fs.writeFile(file, '{');
  await assert.rejects(prefs.patchPrefs('test:1', { volume: 0.7 }), SyntaxError);
  assert.equal(await fs.readFile(file, 'utf8'), '{');
  await fs.writeFile(file, '{}');
  await prefs.patchPrefs('test:1', { volume: 0.7 });
  assert.equal((await prefs.getPrefs('test:1')).volume, 0.7);
});

test('偏好接口在读写异常后返回错误，文件恢复后仍能处理并发请求', async t => {
  const { file } = await fixture(t);
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0 });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${port}/api/prefs`;
  const save = i => fetch(url + '?room=test:' + i, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ volume: i / 10 }), signal: AbortSignal.timeout(3000),
  });
  await fs.writeFile(file, '[]');
  assert.equal((await fetch(url, { signal: AbortSignal.timeout(3000) })).status, 500);
  assert.equal((await save(1)).status, 500);
  assert.equal(await fs.readFile(file, 'utf8'), '[]');
  await fs.unlink(file);
  const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => save(i)));
  assert.ok(responses.every(r => r.ok));
  const saved = await (await fetch(url)).json();
  assert.equal(Object.keys(saved).length, 10);
  assert.deepEqual(saved, JSON.parse(await fs.readFile(file, 'utf8')));
});

test('按房间保存画面模式，拒绝未知值', async t => {
  const { prefs, reload } = await fixture(t);
  for (const fit of ['auto', 'cover', 'contain']) {
    await prefs.patchPrefs('test:' + fit, { fit });
    await prefs.patchPrefs('test:' + fit, { fit: 'invalid' });
    assert.equal((await (await reload()).listPrefs())['test:' + fit].fit, fit);
  }
});

test('抖音协议偏好独立持久化，忽略无效值并保留旧线路序号', async t => {
  const { prefs, reload } = await fixture(t, { 'douyin:1': { line: 1 } });
  for (const douyinProtocol of ['hls', 'flv', 'auto']) {
    await prefs.patchPrefs('douyin:1', { douyinProtocol });
    await prefs.patchPrefs('douyin:1', { douyinProtocol: 'invalid' });
    const saved = await (await reload()).getPrefs('douyin:1');
    assert.equal(saved.douyinProtocol, douyinProtocol);
    assert.equal(saved.line, 1);
  }
});
