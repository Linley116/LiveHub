import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-douyu-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true }));
const { resolve } = await import('../server/resolvers/douyu.js');

function mockRoom(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { pathname } = new URL(url);
    if (pathname === '/') return Response.json({});
    if (pathname.startsWith('/betard/')) return Response.json({ room: { room_id: 42, show_status: 1 } });
    if (pathname.endsWith('/getEncryption')) return Response.json({ error: 0, data: { key: 'mock', rand_str: 'mock' } });
    if (!pathname.includes('getH5PlayV1')) throw Error('意外请求');
    const params = new URLSearchParams(opts.body);
    const cdn = params.get('cdn') || 'main';
    const rate = Number(params.get('rate'));
    calls.push({ cdn, rate });
    const name = await respond(cdn, rate);
    return Response.json({ error: 0, data: {
      rtmp_cdn: cdn, rtmp_url: 'https://test.douyucdn.cn', rtmp_live: name + '.flv', rate: 4,
      multirates: [{ name: '原画', rate: 0 }, { name: '蓝光', rate: 4 }],
      cdnsWithName: ['main', 'a', 'b', 'c'].map(cdn => ({ cdn, name: cdn })),
    } });
  });
  return calls;
}

test('斗鱼主线路先返回，三个慢备用按需并发且只请求一次', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = mockRoom(t, async cdn => {
    if (cdn !== 'main') await gate;
    return cdn;
  });
  const primary = resolve('42');
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.deepEqual(calls.map(c => c.cdn), ['main']);
    const data = await primary;
    assert.equal(data.streams.length, 1);
    const first = data.loadAlternates();
    const second = data.loadAlternates();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(c => c.cdn), ['main', 'a', 'b', 'c']);
    release();
    assert.deepEqual((await first).map(s => s.lineIndex), [1, 2, 3]);
    assert.deepEqual(await second, await first);
    assert.equal(data.streams.length, 1);
  } finally {
    release();
    await primary;
  }
});

test('斗鱼档位回退后忽略失败和重复备用地址，保留原始线路编号', async t => {
  const calls = mockRoom(t, (cdn, rate) => {
    if (rate === 0) throw Error('模拟档位不可用');
    if (cdn === 'a') throw Error('模拟线路失败');
    return cdn === 'b' ? 'main' : cdn;
  });
  const data = await resolve('42', { rate: 0 });
  assert.equal(data.quality, '4');
  assert.equal(data.qualityLocked, true);
  assert.match(data.qualityFallback, /模拟档位/);
  const extra = await data.loadAlternates();
  assert.deepEqual(extra.map(s => s.lineIndex), [3]);
  assert.equal(extra[0].name, 'c · FLV');
  assert.deepEqual(calls.map(c => c.rate), [0, -1, 4, 4, 4]);
});

test('斗鱼接口复用主线路缓存，并发补充备用线路不改变起播结果', async t => {
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0 });
  t.after(() => server.close());
  const request = globalThis.fetch;
  const calls = mockRoom(t, cdn => cdn);
  const url = `http://127.0.0.1:${port}/api/resolve?platform=douyu&room=42&rate=4`;
  const get = async suffix => {
    const res = await request(url + suffix);
    assert.ok(res.ok);
    return res.json();
  };
  const primary = await get('&fresh=1');
  assert.equal(primary.hasAlternates, true);
  assert.equal(primary.streams.length, 1);
  assert.equal(calls.length, 1);
  const [extra, duplicate] = await Promise.all([get('&lines=extra'), get('&lines=extra')]);
  assert.deepEqual(extra, duplicate);
  assert.deepEqual(extra.streams.map(s => s.lineIndex), [1, 2, 3]);
  for (const s of extra.streams) {
    const proxy = new URL(s.url, url);
    assert.equal(proxy.pathname, '/api/proxy');
    assert.equal(proxy.searchParams.get('n'), s.name);
    assert.equal(proxy.searchParams.get('b'), '4');
  }
  assert.deepEqual(await get(''), primary);
  assert.equal(calls.length, 4);
});

for (const stage of ['getEncryption', 'getH5PlayV1']) {
  test('斗鱼登录过期停止换档重试并隐藏平台原始消息 ' + stage, async t => {
    let failures = 0;
    t.mock.method(globalThis, 'fetch', async url => {
      const { pathname } = new URL(url);
      if (pathname === '/') return Response.json({});
      if (pathname.startsWith('/betard/')) return Response.json({ room: { room_id: 42, show_status: 1 } });
      if (pathname.includes(stage)) {
        failures++;
        return Response.json({ error: -1, msg: '登录信息已过期，请重新登录 private-marker' });
      }
      if (pathname.endsWith('/getEncryption')) return Response.json({ error: 0, data: { key: 'mock', rand_str: 'mock' } });
      throw Error('意外请求');
    });
    await assert.rejects(resolve('42', { rate: 0 }), {
      code: 'DOUYU_LOGIN_EXPIRED', retryable: false, message: '斗鱼登录已过期，请在「平台账号」中重新登录',
    });
    assert.equal(failures, 1);
  });
}
