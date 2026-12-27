import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { proxyHandler } from '../server/proxy.js';

function response() {
  return Object.assign(new Writable({
    write(_chunk, _encoding, callback) { this.emit('first'); callback(); },
  }), {
    set() {},
    status(code) { this.code = code; return this; },
    send() { this.end(); },
  });
}

function request(query = {}) {
  return { headers: {}, query: { p: 'huya', u: 'https://mock.msstatic.com/sample.jpg?size=small', img: '1', ...query } };
}

function stall(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let upstream;
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) => {
    upstream = signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  return () => upstream;
}

test('目录图片等待响应头有总时限，带查询参数也适用', async t => {
  const signal = stall(t);
  const res = response();
  const task = proxyHandler(request(), res);
  try {
    t.mock.timers.tick(11999);
    assert.equal(signal().aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal().aborted, true);
    await task;
    assert.equal(res.code, 504);
  } finally {
    res.destroy();
  }
});

test('图片传输中途停顿也按请求发起时间截止，释放响应体', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    t.mock.timers.tick(9000);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'image/jpeg' } });
  });
  const res = response();
  const first = once(res, 'first');
  const task = proxyHandler(request(), res);
  try {
    await first;
    t.mock.timers.tick(3000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
    await task;
    assert.equal(res.destroyed, true);
    assert.equal(res.code, 200);
  } finally {
    res.destroy();
  }
});

test('客户端提前离开即取消，未标记为图片或带房间参数的媒体不套图片时限', async t => {
  const signal = stall(t);
  for (const query of [{}, { img: undefined }, { r: 'mock' }]) {
    const res = response();
    const task = proxyHandler(request(query), res);
    if (Object.keys(query).length) t.mock.timers.tick(30000);
    assert.equal(signal().aborted, false);
    res.destroy();
    await task;
    assert.equal(signal().aborted, true);
    assert.equal(res.code, undefined);
  }
});
