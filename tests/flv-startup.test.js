import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(tmpdir(), 'livehub-flv-startup-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => rm(dir, { recursive: true }));
delete process.env.LIVEHUB_FLV_JITTER_MS;
const { proxyHandler, FlvStartup } = await import('../server/proxy.js');

function tag(type, ts, format, kind = 1) {
  const b = Buffer.alloc(25);
  b[0] = type;
  b.writeUIntBE(10, 1, 3);
  b.writeUIntBE(ts & 0xffffff, 4, 3);
  b[7] = ts >>> 24;
  b[11] = format;
  b[12] = kind;
  b.writeUInt32BE(21, 21);
  return b;
}
const audio = ts => tag(8, ts, 0xaf);
const video = ts => tag(9, ts, 0x27);
const key = ts => tag(9, ts, 0x17);
const header = Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0]);
const config = [header, tag(9, 0, 0x17, 0), tag(8, 0, 0xaf, 0)];
const start = 0xffffff - 500;
const media = Array.from({ length: 101 }, (_, i) => {
  const ts = start + i * 40;
  return [i ? video(ts) : key(ts), audio(ts)];
}).flat();

function prefix(tags) {
  const gate = new FlvStartup();
  for (const [i, buf] of tags.entries()) {
    const count = gate.inspect(buf, i + 1);
    if (count !== 0) return count;
  }
  return 0;
}

test('完整 AVC/AAC 首段仅提前发送前三秒，跨 24 位时间戳边界仍准确', () => {
  assert.equal(prefix([...config, ...media]), config.length + 76 * 2);
  assert.equal(prefix([...config, ...media.slice(0, -1)]), 0);
  assert.equal(prefix([...config, ...media.filter(b => b[0] === 9)]), 0);
});

test('配置不全、非关键帧起播、时间跳变、编码改变均放弃快速放行', () => {
  for (const tags of [
    media, [...config, ...media.slice(2)], [...config, key(start), audio(start + 500)],
    [...config, key(start), video(start - 1)], [...config, key(start), config[1]],
    [...config, tag(9, start, 0x1c)], [...config, tag(8, start, 0x2f)],
    [...config, Buffer.from([9])],
  ]) assert.equal(prefix(tags), -1);
});

async function exercise(t, run, platform = 'huya') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  const writes = [];
  let feed, cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { feed = controller; },
    cancel() { cancelled = true; },
  })));
  const res = Object.assign(new EventEmitter(), {
    get() {}, set() {}, status() {}, end() {},
    write(b) { writes.push(b); return !this.block; },
  });
  const req = { headers: {}, query: { p: platform, u: 'https://test.huya.com/demo.flv' } };
  const task = proxyHandler(req, res);
  const tick = async ms => {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await tick(0);
    await run({ tick, writes, res, send: items => feed.enqueue(Buffer.concat(items)) });
  } finally {
    res.emit('close');
    await task;
    assert.equal(cancelled, true);
  }
}

test('代理遇到背压暂停，恢复后仅放行首段，尾部和新包仍按各自到达时间等待 800 ms', async t => {
  await exercise(t, async ({ tick, writes, send, res }) => {
    const input = [...config, ...media];
    res.block = true;
    send(input);
    await tick(25);
    assert.equal(writes.length, 1);
    res.block = false;
    res.emit('drain');
    await tick(75);
    assert.deepEqual(writes, input.slice(0, config.length + 76 * 2));
    const next = video(start + 4040);
    send([next]);
    await tick(675);
    assert.equal(writes.length, config.length + 76 * 2);
    await tick(25);
    assert.deepEqual(writes, input);
    await tick(100);
    assert.deepEqual(writes, [...input, next]);
  });
});

test('预载不足时按原期限输出，起播后收到突发数据不会再次提前发送', async t => {
  await exercise(t, async ({ tick, writes, send }) => {
    const first = [...config, ...media.slice(0, 10)];
    send(first);
    await tick(775);
    assert.equal(writes.length, 0);
    await tick(25);
    assert.deepEqual(writes, first);
    send(media.slice(10));
    await tick(775);
    assert.deepEqual(writes, first);
    await tick(25);
    assert.deepEqual(writes, [...config, ...media]);
  });
});

test('退出时仍有未到期的尾部，取消上游且不在后台补写', async t => {
  await exercise(t, async ({ tick, writes, send, res }) => {
    send([...config, ...media]);
    await tick(25);
    const size = writes.length;
    assert.equal(size, config.length + 76 * 2);
    res.emit('close');
    await tick(2000);
    assert.equal(writes.length, size);
    assert.equal(res.listenerCount('drain'), 0);
  });
});

test('抖音双轨满两秒才放行前 1.5 秒，其余仍等满 800 ms', async t => {
  await exercise(t, async ({ tick, writes, send }) => {
    const input = [...config, ...media.slice(0, 102)];
    send(input.slice(0, -1));
    await tick(50);
    assert.equal(writes.length, 0);
    send(input.slice(-1));
    await tick(25);
    assert.deepEqual(writes, input.slice(0, config.length + 38 * 2));
    await tick(725);
    assert.deepEqual(writes, input.slice(0, -1));
    await tick(50);
    assert.deepEqual(writes, input);
  }, 'douyin');
});
