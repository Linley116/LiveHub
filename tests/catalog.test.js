import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-catalog-'));
process.env.LIVEHUB_DATA_DIR = dir;
delete process.env.LIVEHUB_SPEED_TEST;
after(() => fs.rm(dir, { recursive: true }));
const { resolveRoom, PLATFORMS } = await import('../server/resolvers/index.js');
const store = await import('../server/store.js');

test('并发写入后刷新只合并未过期的房间，保留置顶、改名、排序及删除', async () => {
  const records = [1, 2, 3, 4].map(i => ({ platform: 'huya', roomId: String(i), lastChecked: null }));
  await Promise.all(records.map(store.addRoom));
  const before = new Map((await store.listRooms()).map(room => [room.key, room]));
  assert.equal(before.size, 4);
  await Promise.all([
    store.updateRoom('huya:1', { customTitle: '标题', pinned: true }),
    store.removeRoom('huya:2'),
    store.updateRoom('huya:3', { title: '刚进房', lastChecked: 50 }),
    store.reorderRooms(['huya:4', 'huya:4', 'huya:1']),
  ]);
  await store.updateRooms(new Map([...before.keys()].map(key => [key, { title: '旧刷新', lastChecked: 40 }])), before);
  const rooms = await store.listRooms();
  assert.deepEqual(rooms.map(r => r.key), ['huya:4', 'huya:1', 'huya:3']);
  assert.equal(rooms[1].customTitle, '标题');
  assert.equal(rooms[1].pinned, true);
  assert.equal(rooms[1].lastChecked, 40);
  assert.equal(rooms[2].title, '刚进房');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'rooms.json'))).rooms, rooms);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'rooms.json.bak'))).rooms[1].lastChecked, null);
});

test('四平台开播房间可只查目录，不访问播放接口或视频节点', async t => {
  const unexpected = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/spi') || pathname === '/' || pathname === '/1234') return Response.json({});
    if (pathname.endsWith('/room_init')) return Response.json({ code: 0, data: { room_id: 1234 } });
    if (pathname.endsWith('/get_info')) return Response.json({ code: 0, data: { uid: 1, live_status: 1 } });
    if (pathname.endsWith('/Master/info')) return Response.json({ data: { info: { uname: '主播' } } });
    if (pathname === '/betard/1234') return Response.json({ room: { nickname: '主播', room_id: 1234, show_status: 1 } });
    if (pathname === '/cache.php') return Response.json({ status: 200, data: { liveStatus: 'ON', liveData: { nick: '主播' }, stream: {} } });
    if (pathname.endsWith('/enter/')) return Response.json({ data: { data: [{ status: 2 }], user: { nickname: '主播' } } });
    unexpected.push(url);
    throw Error('非目录请求');
  });
  for (const platform of Object.keys(PLATFORMS)) {
    const result = await resolveRoom(platform, '1234', { metadataOnly: true });
    assert.equal(result.live, true);
    assert.equal(result.anchor, '主播');
    assert.deepEqual(result.streams, []);
  }
  assert.deepEqual(unexpected, []);
});

test('B 站取流跳过失效首选节点，选中可用线路即取消慢探测', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url.includes('/room_init')) return Response.json({ code: 0, data: { room_id: 2 } });
    if (url.includes('/get_info')) return Response.json({ code: 0, data: { live_status: 1 } });
    if (url.includes('getRoomPlayInfo')) {
      const codec = { current_qn: 10000, codec_name: 'avc', base_url: '/a.flv',
        url_info: ['bad', 'good', 'slow'].map(name => ({ host: 'https://' + name + '.invalid' })) };
      const stream = [{ format: [{ codec: [codec] }] }];
      return Response.json({ code: 0, data: { live_status: 1, playurl_info: { playurl: { stream } } } });
    }
    if (url.includes('bad.invalid')) return new Response('', { status: 403 });
    if (url.includes('good.invalid')) return new Response('FLV');
    if (url.includes('slow.invalid')) return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); });
    });
    return Response.json({});
  });
  const result = await resolveRoom('bilibili', '2');
  assert.deepEqual(result.streams.map(s => s.hostIndex), [1, 2, 0]);
  assert.ok(cancelled);
});

test('本地 API 合并重复刷新与解析，区分画质、强制重连，卡顿默认不测速', async t => {
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0 });
  t.after(() => server.close());
  const nativeFetch = globalThis.fetch;
  const external = [];
  t.mock.method(globalThis, 'fetch', async url => { external.push(url); throw Error('禁止外网'); });
  let catalog = 0, playback = 0;
  t.mock.method(PLATFORMS.huya, 'resolve', async (roomId, opts) => {
    await delay(25);
    if (opts.metadataOnly) catalog++;
    else playback++;
    return { platform: 'huya', roomId, title: '开播', live: true, streams: opts.metadataOnly ? [] : [{ type: 'flv', url: 'https://example.invalid/demo.flv' }] };
  });
  const api = async (route, body) => {
    const res = await nativeFetch('http://127.0.0.1:' + port + '/api/' + route, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.ok(res.ok);
    return res.json();
  };
  const added = await api('rooms', { input: 'huya 9999' });
  assert.equal(added.pending, false);
  assert.equal(catalog, 1);
  const [first, second] = await Promise.all([1, 2].map(() => api('rooms/refresh', { force: true })));
  assert.deepEqual(first, second);
  assert.equal(catalog, 1 + first.rooms.length);
  assert.equal(playback, 0);
  assert.equal((await api('rooms/refresh', {})).refreshed, 0);
  // 同一次静默刷新只解析过期房间，不拉取仍然新鲜的房间。
  const extra = await store.addRoom({ platform: 'huya', roomId: '9988', lastChecked: Date.now() - 90_000 });
  const before = catalog;
  const partial = await api('rooms/refresh', {});
  assert.equal(partial.refreshed, 1);
  assert.equal(catalog, before + 1);
  assert.equal(partial.rooms.find(room => room.key === extra.room.key).live, true);
  assert.equal(playback, 0);
  const route = 'resolve?platform=huya&room=9999&ratio=0';
  await Promise.all([api(route), api(route)]);
  await api(route);
  assert.equal(playback, 1);
  await api(route + '&fresh=1');
  await api('resolve?platform=huya&room=9999&ratio=1000');
  assert.equal(playback, 3);
  await api('diagnostics', { kind: 'waiting' });
  assert.deepEqual(external, []);
});

test('恢复刷新绕过普通冷却，只核实网络异常和旧版未知状态，保护验证、限流和正常房间', async t => {
  const { refreshCatalog, failurePatch, networkFailure } = await import('../server/room-service.js');
  const failure = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', detail: 'private' } });
  assert.equal(networkFailure(failure), 'connection');
  assert.equal(networkFailure({ cause: { code: 'ENOTFOUND' } }), 'dns');
  assert.equal(networkFailure({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'tls');
  assert.equal(networkFailure({ name: 'TimeoutError' }), 'timeout');
  assert.equal(networkFailure({ code: 'DOUYIN_VERIFICATION', retryable: false }), null);
  assert.doesNotMatch(JSON.stringify(failurePatch(failure)), /private|ECONNRESET/);
  const checked = Date.now() - 4000;
  const catalog = [
    failurePatch(failure), { status: 'unknown' }, { status: 'restricted' },
    { status: 'live' }, { status: 'unknown', failure: 'manual' }, { status: 'no_stream' },
  ];
  for (const [i, fields] of catalog.entries()) {
    await store.addRoom({ platform: 'huya', roomId: String(5000 + i), ...fields, lastChecked: checked });
  }
  const seen = [];
  t.mock.method(PLATFORMS.huya, 'resolve', async (roomId, opts) => {
    seen.push(roomId);
    assert.equal(opts.metadataOnly, true);
    return { roomId, live: roomId === '5000', streams: [] };
  });
  await refreshCatalog(false, true);
  assert.deepEqual(seen.sort(), ['5000', '5001']);
  assert.equal((await store.getRoom('huya:5000')).status, 'live');
  assert.equal((await store.getRoom('huya:5000')).failure, null);
  assert.equal((await store.getRoom('huya:5001')).status, 'offline');
  assert.equal((await refreshCatalog(false, true)).refreshed, 0);
});

test('目录先推送已完成的房间，慢房间结束后返回完整结果', async t => {
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0 });
  t.after(() => server.close());
  const gate = Promise.withResolvers();
  t.mock.method(PLATFORMS.huya, 'resolve', async roomId => {
    if (roomId === '7771') await gate.promise;
    return { roomId, live: true, streams: [] };
  });
  for (const roomId of ['7771', '7772']) await store.addRoom({ platform: 'huya', roomId, lastChecked: null });
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/api/rooms/refresh', {
      method: 'POST', headers: { Accept: 'application/x-ndjson' }, signal: AbortSignal.timeout(5000),
    });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    while (!text.includes('"7772"')) {
      const part = await reader.read();
      assert.ok(!part.done);
      text += part.value;
    }
    assert.ok(!text.includes('"7771"'));
    gate.resolve();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += value;
    }
    const last = JSON.parse(text.trim().split('\n').at(-1));
    assert.ok(last.rooms.some(r => r.roomId === '7771' && r.live));
  } finally { gate.resolve(); }
});
