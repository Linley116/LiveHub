import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-proxy-'));
process.env.LIVEHUB_DATA_DIR = dir;
process.env.LIVEHUB_FLV_JITTER_MS = '0';
after(() => fs.rm(dir, { recursive: true }));
const { FlvTagSplitter, FlvTimeline, proxyHandler } = await import('../server/proxy.js');
const header = Buffer.from('464c5601050000000900000000', 'hex');

function tag(type, size, ts) {
  const bytes = Buffer.alloc(size + 15, 0xab);
  bytes[0] = type;
  bytes.writeUIntBE(size, 1, 3);
  bytes.writeUIntBE(ts & 0xffffff, 4, 3);
  bytes[7] = ts >>> 24;
  bytes.writeUInt32BE(size + 11, size + 11);
  return { type, ts, buf: bytes };
}

test('FLV 任意拆分保留文件头、音视频、脚本、扩展时间戳和所有字节', () => {
  const tags = [tag(18, 0, 0), tag(8, 8, 10), tag(9, 65539, 0xffab1234), tag(9, 7, 0xffffffff)];
  const bytes = Buffer.concat([header, ...tags.map(t => t.buf)]);
  for (const size of [1, 2, 7, 11, 13, 17, 513, 4096, bytes.length]) {
    const headers = [], result = [];
    const splitter = new FlvTagSplitter(h => headers.push(h));
    for (let i = 0; i < bytes.length; i += size) result.push(...splitter.push(bytes.subarray(i, i + size)));
    assert.deepEqual(headers, [header]);
    assert.deepEqual(result, tags);
  }
});

test('换线时跳过重叠 tag，重置时间戳后输出仍递增', () => {
  const timeline = new FlvTimeline();
  const first = timeline.segment(), next = timeline.segment();
  assert.ok(timeline.accept(first, tag(9, 256, 8000)));
  assert.equal(timeline.accept(next, tag(9, 256, 7500)), null);
  const out = timeline.accept(next, tag(9, 256, 0));
  assert.equal(out.readUIntBE(4, 3), 8001);
});

// 上游按脚本依次返回指定寿命的流，脚本用完后所有建连均失败。
async function reconnect(t, lifetimes, leave = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  let attempts = 0, ended = 0, finished = false;
  const res = Object.assign(new EventEmitter(), {
    get() {}, set() {}, status() {}, write() { return true; }, end() { ended++; },
  });
  t.mock.method(globalThis, 'fetch', async () => {
    const life = lifetimes[attempts++];
    if (life == null) {
      if (leave) setTimeout(() => res.emit('close'), 50);
      throw Error('模拟建连失败');
    }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.concat([header, tag(9, 128, 0).buf]));
        setTimeout(() => controller.close(), life);
      },
    }));
  });
  const room = t.name;
  const req = { headers: {}, query: { p: 'huya', r: room, u: 'https://test.huya.com/live.flv' } };
  const task = proxyHandler(req, res).finally(() => { finished = true; });
  // 按步推进，给每次计时器触发后的流读取和 Promise 留出执行机会。
  for (let i = 0; !finished && i < 200; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  assert.ok(finished, '应在有限次数内停止重连');
  await task;
  assert.equal(ended, leave ? 0 : 1);
  const logs = (await fs.readFile(path.join(dir, 'proxy.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const failures = logs.filter(e => e.room === room && e.event === 'reconnect_fail');
  return { attempts, failures: failures.map(e => e.fails) };
}

test('FLV 稳定播放后断流，连续建连失败六次就结束转发', async t => {
  assert.deepEqual(await reconnect(t, [3050]), { attempts: 7, failures: [1, 2, 3, 4, 5, 6] });
});

test('FLV 秒断只统计一次，稳定恢复后重新累计失败', async t => {
  assert.deepEqual(await reconnect(t, [100, null, 3050]), { attempts: 9, failures: [2, 1, 2, 3, 4, 5, 6] });
});

test('FLV 重试等待期间离开房间，不再建连', async t => {
  assert.deepEqual(await reconnect(t, [3050], true), { attempts: 2, failures: [1] });
});

test('慢播放器写入受阻时等 drain，离开房间后终止上游', { timeout: 3500 }, async t => {
  const chunks = [header, tag(9, 128, 0).buf, tag(8, 20, 20).buf];
  const writes = [];
  let cancelled = false, upstreamSignal;
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    upstreamSignal = signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.concat(chunks)); },
      cancel() { cancelled = true; },
    }));
  });
  const res = Object.assign(new EventEmitter(), {
    get() {}, set() {}, status() {}, end() {},
    write(chunk) {
      writes.push(chunk);
      this.emit('sent');
      return writes.length > 1;
    },
  });
  const req = { headers: {}, query: { p: 'huya', u: 'https://test.huya.com/live.flv' } };
  const task = proxyHandler(req, res);
  try {
    await once(res, 'sent', { signal: AbortSignal.timeout(1000) });
    await delay(80);
    assert.equal(writes.length, 1);
    res.emit('drain');
    await once(res, 'sent', { signal: AbortSignal.timeout(1000) });
    assert.deepEqual(writes, chunks);
  } finally {
    res.emit('close');
    await task;
  }
  assert.ok(upstreamSignal.aborted && cancelled);
});
