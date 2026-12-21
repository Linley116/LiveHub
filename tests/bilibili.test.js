import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-bili-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true }));
const { resolve } = await import('../server/resolvers/bilibili.js');

function codec(qn, ...names) {
  return { current_qn: qn, codec_name: 'avc', base_url: '/test.flv',
    url_info: names.map(name => ({ host: 'https://' + name + '.invalid' })) };
}

function simulate(t, codecs, probe) {
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    const { pathname, hostname } = new URL(url);
    if (pathname.endsWith('/spi')) return Response.json({});
    if (pathname.endsWith('/room_init')) return Response.json({ code: 0, data: { room_id: 1 } });
    if (pathname.endsWith('/get_info')) return Response.json({ code: 0, data: { live_status: 1 } });
    if (pathname.endsWith('/getRoomPlayInfo')) {
      const stream = [{ format: [{ codec: codecs, format_name: 'flv' }] }];
      return Response.json({ code: 0, data: { live_status: 1, playurl_info: { playurl: { stream } } } });
    }
    return probe(hostname.split('.')[0], signal);
  });
  return resolve('1');
}

test('B 站同档备用就绪就取消挂起的首选，保留全部手动线路', async t => {
  let cancelled = false;
  // 冻结超时，验证备用线路返回不依赖首选节点的超时回调。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = simulate(t, [codec(10000, 'slow', 'ready')], (name, signal) => {
    if (name === 'slow') return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); });
    });
    return new Response('FLV');
  });
  await new Promise(resolve => setImmediate(resolve));
  const cancelledBeforeTimeout = cancelled;
  t.mock.timers.tick(2500);
  const result = await pending;
  assert.equal(cancelledBeforeTimeout, true);
  assert.deepEqual(result.streams.map(s => s.hostIndex), [1, 0]);
  assert.deepEqual(result.streams.map(s => s.lineIndex), [1, 0]);
});

test('B 站低画质先到也不会抢占高画质，首选可用时保持原序', async t => {
  const result = await simulate(t, [codec(10000, 'primary'), codec(250, 'fast')], async name => {
    if (name === 'primary') await new Promise(resolve => setImmediate(resolve));
    return new Response('FLV');
  });
  assert.deepEqual(result.streams.map(s => s.qn), [10000, 250]);
});

test('B 站全部节点失败时仍返回原始线路供播放器尝试', async t => {
  const result = await simulate(t, [codec(10000, 'bad', 'empty')], name =>
    name === 'bad' ? new Response('', { status: 503 }) : new Response(null));
  assert.deepEqual(result.streams.map(s => s.hostIndex), [0, 1]);
  assert.ok(result.streams.every(s => s.unavailable));
});

test('B 站高档全部超时后使用已就绪的低档，结束所有挂起的探测', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = 0;
  const pending = simulate(t, [codec(10000, 'a', 'b'), codec(250, 'low')], (name, signal) => {
    if (name === 'low') return new Response('FLV');
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborted++; reject(signal.reason); });
    });
  });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2500);
  const result = await pending;
  assert.equal(aborted, 2);
  assert.deepEqual(result.streams.map(s => s.qn), [250, 10000, 10000]);
});
