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
