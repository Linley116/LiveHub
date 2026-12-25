import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exportDiagnostics, FIRST_FRAME_FIELDS } from '../server/diagnostics.js';

const frame = {
  kind: 'first_frame', platform: 'huya', protocol: 'hls', origin: 'card', method: 'rvfc',
  retried: false, retries: 0, prepMs: 10, resolveMs: 20, waitMs: 70, totalMs: 100,
};
const sensitive = {
  account: 'mock-account', roomId: 987654321, roomKey: 'mock-room', anchor: '模拟主播',
  cookie: 'mock-cookie', token: 'mock-token', url: 'https://example.invalid/live?sign=mock-sign',
  path: '/mock/private/file', sample: [{ secret: 'mock-secret' }], at: 'mock-time', localAt: 'mock-time',
};
const jsonl = records => records.map(r => JSON.stringify(r)).join('\n') + '\n';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-export-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'diagnostics.jsonl');
}

test('导出对当前和轮转日志重新过滤，原文件不变，坏行不影响有效记录', async t => {
  const file = await fixture(t);
  const old = jsonl([{ ...frame, ...sensitive }, { ...sensitive, kind: 'periodic', platform: 'huya', engine: 'hls' }]);
  const current = '\n{broken\n' + jsonl([
    null, [], { ...sensitive, kind: 'unrecognized' },
    { ...frame, ...sensitive, retried: true, retries: 1, totalMs: 300 },
    { ...sensitive, kind: 'waiting', platform: 'huya', engine: 'hls' },
    { ...sensitive, kind: 'freeze', platform: 'huya', engine: 'hls' },
  ]) + '{"kind":"first_frame"';
  await fs.writeFile(file + '.1', old);
  await fs.writeFile(file, current);
  const result = await exportDiagnostics(file);
  assert.deepEqual(result, {
    firstFrames: [frame, { ...frame, retried: true, retries: 1, totalMs: 300 }],
    summary: [{
      platform: 'huya', protocol: 'hls', successCount: 2, failureCount: null,
      medianMs: 200, p95Ms: 300, waitingCount: 1, freezeCount: 1, periodicCount: 1,
    }],
  });
  assert.deepEqual(Object.keys(result.firstFrames[0]), FIRST_FRAME_FIELDS);
  assert.doesNotMatch(JSON.stringify(result), /mock|987654321|模拟主播|example\.invalid/);
  assert.equal(await fs.readFile(file, 'utf8'), current);
  assert.equal(await fs.readFile(file + '.1', 'utf8'), old);
});

test('白名单值中的凭据、数字字符串、嵌套对象不透传，不把无效样本算成成功', async t => {
  const file = await fixture(t);
  await fs.writeFile(file, jsonl([
    ...FIRST_FRAME_FIELDS.map(k => ({ ...frame, [k]: sensitive.url })),
    { ...frame, origin: { toString: 'mock-secret' } },
    { ...frame, totalMs: String(sensitive.roomId) },
    { ...frame, prepMs: [sensitive.roomId] },
    { kind: 'first_frame' },
    { kind: 'waiting', platform: '__proto__', engine: sensitive.token, ...sensitive },
    { kind: 'freeze', platform: sensitive.account, engine: { ...sensitive } },
  ]));
  assert.deepEqual(await exportDiagnostics(file), {
    firstFrames: [],
    summary: [{
      platform: 'unknown', protocol: 'unknown', successCount: 0, failureCount: null,
      medianMs: null, p95Ms: null, waitingCount: 1, freezeCount: 1, periodicCount: 0,
    }],
  });
});

test('平台与协议分组隔离，P95 取第 ceil(0.95 × n) 个有序样本', async t => {
  const file = await fixture(t);
  const samples = Array.from({ length: 20 }, (_, i) => ({ ...frame, totalMs: 120 - i }));
  await fs.writeFile(file + '.1', jsonl([...samples, { ...frame, protocol: 'flv' }, { ...frame, platform: 'douyu' }]));
  const { summary } = await exportDiagnostics(file);
  assert.deepEqual(summary.map(g => [g.platform, g.protocol, g.successCount, g.medianMs, g.p95Ms]), [
    ['huya', 'hls', 20, 110.5, 119], ['huya', 'flv', 1, 100, 100], ['douyu', 'hls', 1, 100, 100],
  ]);
});

test('一键下载只读 JSON，无记录不建目录，读取错误不返回路径', async t => {
  const dir = path.join(path.dirname(await fixture(t)), 'mock-private');
  const file = path.join(dir, 'diagnostics.jsonl');
  const previous = process.env.LIVEHUB_DATA_DIR;
  process.env.LIVEHUB_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.LIVEHUB_DATA_DIR;
    else process.env.LIVEHUB_DATA_DIR = previous;
  });
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0 });
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + port;
  const get = () => fetch(base + '/api/diagnostics/export', { signal: AbortSignal.timeout(3000) });
  const page = await (await fetch(base)).text();
  assert.match(page, /<a [^>]*href="\/api\/diagnostics\/export"[^>]*download="livehub-diagnostics.json"/);
  const empty = await get();
  assert.equal(empty.status, 200);
  assert.match(empty.headers.get('content-type'), /^application\/json/);
  assert.match(empty.headers.get('content-disposition'), /attachment; filename="livehub-diagnostics.json"/);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await empty.json(), { firstFrames: [], summary: [] });
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });

  const posted = await fetch(base + '/api/diagnostics', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...frame, ...sensitive }),
  });
  assert.equal(posted.status, 200);
  const exported = await (await get()).json();
  assert.deepEqual(exported.firstFrames, [frame]);
  assert.doesNotMatch(JSON.stringify(exported), /mock|987654321|模拟主播|example\.invalid/);

  await fs.unlink(file);
  await fs.mkdir(file);
  const err = await get();
  assert.equal(err.status, 500);
  assert.deepEqual(await err.json(), { error: '无法读取本地诊断记录' });
});
