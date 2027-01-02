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
    // 首轮恢复只能写出最新状态，第二次 drain 从未写出的消息开始。
    response.emit('drain');
    assert.equal(writes.length, 2);
    blocked = false;
    response.emit('drain');
    assert.equal(writes.length, 3);
    assert.match(writes[1], /new-status/);
    const contents = text => [...text.matchAll(/"content":"(\d+)"/g)].map(m => Number(m[1]));
    assert.deepEqual(contents(writes[0]), Array.from({ length: 60 }, (_, i) => i));
    assert.deepEqual(contents(writes[2]), Array.from({ length: 60 }, (_, i) => 940 + i));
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

test('抖音断线仅续传漏掉的弹幕，重新进房或切台不重播，过期游标最多补一屏', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = CONNECTORS.douyin;
  const feeds = new Map();
  CONNECTORS.douyin = { meta: {}, connect(options) {
    feeds.set(options.roomId, options.onMessage);
    return { close() {} };
  } };
  t.after(() => { CONNECTORS.douyin = original; });
  const received = [];
  let initial;
  const receive = (kind, msg) => {
    if (kind === 'message') received.push(msg);
    else initial ??= msg.eventId;
  };
  const enter = (room, cursor) => subscribe('douyin', room, receive, cursor);
  const leave = enter('a');
  feeds.get('a')({ content: 'first' });
  const cursor = received.pop().eventId;
  leave();
  assert.match(initial, /\.0$/);
  enter('a', initial)();
  assert.equal(received.pop().eventId, cursor);
  feeds.get('a')({ content: 'missed' });
  enter('a')();
  assert.equal(received.length, 0);
  enter('a', cursor)();
  assert.deepEqual(received.map(row => row.content), ['missed']);
  const next = received.pop().eventId;
  enter('a', next)();
  enter('b')();
  feeds.get('b')({ content: 'other' });
  enter('b', cursor)();
  assert.equal(received.length, 0);
  for (let i = 0; i < 80; i++) feeds.get('a')({ content: String(i) });
  enter('a', next)();
  assert.equal(received.length, 60);
  assert.equal(received[0].content, '20');
  assert.equal(received.at(-1).content, '79');
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60000);
  assert.equal(getDanmakuStatus('douyin').activeRooms, 0);
});

test('同轮弹幕合并写入，续传游标与状态有序，单条消息无需等待定时器', async t => {
  let feed;
  const original = CONNECTORS.douyin;
  CONNECTORS.douyin = { meta: {}, connect(o) { feed = o; return { close() {} }; } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { CONNECTORS.douyin = original; });
  const { server, port } = await startServer({ port: 0 });
  t.after(() => { server.closeAllConnections(); server.close(); });
  let response;
  server.on('request', (_, res) => { response = res; });
  const req = http.get({ host: '127.0.0.1', port, path: '/api/danmaku/stream?platform=douyin&room=batch', agent: false });
  const [client] = await once(req, 'response');
  const done = once(response, 'close');
  const writes = [];
  t.mock.method(response, 'write', chunk => { writes.push(chunk); return true; });
  try {
    feed.onMessage({ content: 'a' });
    feed.onMessage({ content: 'b' });
    feed.onStatus('connected', 'ready');
    feed.onMessage({ content: 'c' });
    await Promise.resolve();
    assert.equal(writes.length, 2);
    const events = writes.join('').trim().split('\n\n');
    assert.deepEqual(events.map(e => e.split('\n')[0]), ['event: message', 'event: message', 'event: status', 'event: message']);
    for (const [i, e] of [events[0], events[1], events[3]].entries()) {
      const [, id, data] = e.split('\n');
      const payload = JSON.parse(data.slice(6));
      assert.equal(id, 'id: ' + payload.eventId);
      assert.ok(id.endsWith('.' + (i + 1)));
      assert.equal(payload.content, 'abc'[i]);
    }

    // 超长消息及时写出，同一轮的后续短消息仍要在微任务中发送。
    writes.length = 0;
    feed.onMessage({ content: 'x'.repeat(17000) });
    assert.equal(writes.length, 1);
    feed.onMessage({ content: 'after-large' });
    await Promise.resolve();
    assert.equal(writes.length, 2);
    assert.match(writes[1], /after-large/);

    // 会话在微任务执行前被关闭，不能再写入旧消息。
    feed.onMessage({ content: 'discard' });
    response.end();
    await Promise.resolve();
    assert.equal(writes.length, 2);
  } finally {
    client.destroy();
    await done;
    t.mock.timers.tick(60000);
  }
});

test('重新联网立即唤醒弹幕退避，旧连接迟到的关闭和消息不干扰新订阅', async t => {
  const { recoverDanmaku } = await import('../server/danmaku/hub.js');
  const calls = [], messages = [];
  connector(t, opts => {
    calls.push(opts);
    return { close: () => opts.onClose(null) };
  });
  const leave = subscribe('huya', '41', (type, item) => {
    if (type === 'message') messages.push(item.content);
  });
  await new Promise(resolve => setImmediate(resolve));
  calls[0].onClose(null);
  recoverDanmaku('huya', '42');
  assert.equal(calls.length, 1);
  recoverDanmaku('huya', '41');
  recoverDanmaku('huya', '41');
  await new Promise(resolve => setImmediate(resolve));
  calls[0].onClose(null);
  calls[0].onMessage({ content: 'old' });
  calls[1].onMessage({ content: 'new' });
  t.mock.timers.tick(30000);
  assert.deepEqual(messages, ['new']);
  assert.equal(calls.length, 2);
  leave();
  t.mock.timers.tick(60000);
  assert.equal(getDanmakuStatus('huya').activeRooms, 0);
});

test('唤醒不重连已退出、被平台拒绝或刚收到消息的弹幕', async t => {
  const { recoverDanmaku } = await import('../server/danmaku/hub.js');
  const calls = [];
  connector(t, opts => { calls.push(opts); return { close() {} }; });
  const leave = ['51', '52', '53'].map(id => subscribe('huya', id, () => {}));
  await new Promise(resolve => setImmediate(resolve));
  calls[0].onClose(null);
  leave[0]();
  calls[1].onClose({ fatal: true, message: 'blocked' });
  calls[2].onMessage({ content: 'ok' });
  for (const id of ['51', '52', '53']) recoverDanmaku('huya', id);
  assert.equal(calls.length, 3);
  leave[1]();
  leave[2]();
  t.mock.timers.tick(60000);
});

test('弹幕退避期间离开不在后台重连，空闲回收前回来只建立一次连接', async t => {
  const calls = [];
  connector(t, opts => { calls.push(opts); return { close() {} }; });
  const leave = subscribe('huya', '61', () => {});
  await new Promise(resolve => setImmediate(resolve));
  calls[0].onClose(null);
  leave();
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 1);
  const back = subscribe('huya', '61', () => {});
  assert.equal(calls.length, 2);
  back();
  t.mock.timers.tick(60000);
});

test('斗鱼睡眠后替换刚收到缓存消息的旧连接，忽略迟到数据和重复恢复通知', async t => {
  const { resumeDouyuChat, recoverDanmaku } = await import('../server/danmaku/hub.js');
  const original = CONNECTORS.douyu;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { CONNECTORS.douyu = original; });
  const calls = [], closed = [], messages = [];
  CONNECTORS.douyu = { meta: { name: 'test' }, connect(opts) {
    calls.push(opts);
    opts.onStatus('connected', 'ok');
    return { close() { closed.push(opts.roomId); opts.onClose(null); } };
  } };
  const leave = subscribe('douyu', '71', (kind, data) => {
    if (kind === 'message') messages.push(data.content);
  });
  subscribe('douyu', '72', () => {})();
  await new Promise(resolve => setImmediate(resolve));
  calls[0].onMessage({ content: 'buffered' });
  resumeDouyuChat();
  recoverDanmaku('douyu', '71');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ['71', '72']);
  assert.equal(calls.length, 3);
  calls[0].onMessage({ content: 'late' });
  calls[2].onMessage({ content: 'fresh' });
  assert.deepEqual(messages, ['buffered', 'fresh']);
  leave();
  t.mock.timers.tick(60000);
  assert.equal(getDanmakuStatus('douyu').activeRooms, 0);
});
