import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-sse-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true, force: true }));
const { CONNECTORS, subscribe, getDanmakuStatus } = await import('../server/danmaku/hub.js');
const { startServer } = await import('../server/index.js');

function connector(t, connect) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = CONNECTORS.huya;
  CONNECTORS.huya = { meta: { name: 'test' }, connect };
  t.after(() => { CONNECTORS.huya = original; });
}

test('空闲回收后才完成的弹幕连接也会关闭，不影响重新进入的同一房间', async t => {
  const pending = [], closed = [];
  connector(t, () => new Promise(resolve => pending.push(resolve)));
  const leave = subscribe('huya', '1', () => {});
  leave();
  t.mock.timers.tick(60000);
  assert.equal(getDanmakuStatus('huya').activeRooms, 0);
  const leaveAgain = subscribe('huya', '1', () => {});
  pending[0]({ close: () => closed.push('old') });
  pending[1]({ close: () => closed.push('new') });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ['old']);
  leaveAgain();
  t.mock.timers.tick(60000);
  assert.deepEqual(closed, ['old', 'new']);
});

test('连续切台 1000 次，同房间复用连接，空闲期满后全部释放', async t => {
  let opened = 0, closed = 0;
  connector(t, () => {
    opened++;
    return { close() { closed++; } };
  });
  for (let i = 0; i < 1000; i++) {
    const leave = subscribe('huya', String(i % 10), () => {});
    leave();
    t.mock.timers.tick(100);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, 10);
  assert.equal(closed, 0);
  t.mock.timers.tick(60000);
  assert.equal(closed, opened);
  assert.equal(getDanmakuStatus('huya').activeRooms, 0);
});

test('停读的 SSE 客户端只保留有限条消息和最新状态，不阻塞同房间其他订阅者', async t => {
  let upstream, closed = 0;
  connector(t, options => {
    upstream = options;
    return { close() { closed++; } };
  });
  const { server, port } = await startServer({ port: 0 });
  t.after(() => { server.closeAllConnections(); server.close(); });
  let response;
  server.on('request', (_, res) => { response = res; });
  const req = http.get({ host: '127.0.0.1', port, path: '/api/danmaku/stream?platform=huya&room=2', agent: false });
  const [client] = await once(req, 'response');
  let fast = 0;
  const leave = subscribe('huya', '2', kind => { if (kind === 'message') fast++; });
  const writes = [];
  let blocked = true;
  t.mock.method(response, 'write', chunk => { writes.push(chunk); return !blocked; });
  try {
    for (let i = 0; i < 1000; i++) upstream.onMessage({ content: String(i) });
    upstream.onStatus('connecting', 'old-status');
    upstream.onStatus('connected', 'new-status');
    assert.equal(fast, 1000);
    assert.equal(writes.length, 1);
    // 首轮恢复只能再写一条，第二次 drain 接着从未写出的消息开始。
    response.emit('drain');
    assert.equal(writes.length, 2);
    blocked = false;
    response.emit('drain');
    assert.equal(writes.length, 62);
    assert.match(writes[1], /new-status/);
    assert.match(writes[2], /"content":"940"/);
    assert.match(writes.at(-1), /"content":"999"/);
  } finally {
    const done = once(response, 'close');
    client.destroy();
    await done;
    leave();
    t.mock.timers.tick(60000);
  }
  assert.equal(closed, 1);
  assert.equal(getDanmakuStatus('huya').activeRooms, 0);
});
