import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'lh-fixture-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true }));
const accounts = await import('../server/accounts.js');
const { resolveRoom, PLATFORMS } = await import('../server/resolvers/index.js');
const platforms = accounts.ACCOUNT_PLATFORMS;

for (const platform of platforms) {
  test(platform + ' 换号、登出和迟到响应均不得带回上一会话字段', async t => {
    const seen = [];
    const started = Promise.withResolvers(), delayed = Promise.withResolvers();
    let hold = false, signedIn = true;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      const { pathname } = new URL(url);
      if (pathname === '/' || pathname === '/42' || pathname.endsWith('/spi')) return Response.json({});
      seen.push(opts.headers.Cookie || '');
      if (hold) {
        hold = false;
        started.resolve();
        await delayed.promise;
      }
      const data = {
        bilibili: { code: 0, data: { room_id: 42, live_status: 0 } },
        huya: { status: 200, data: { liveStatus: 'OFF', liveData: { profileRoom: 42 } } },
        douyu: { room: { room_id: 42, show_status: 0 } },
        douyin: { data: { data: [{ status: 4, web_rid: '42' }] } },
      };
      return Response.json(data[platform], signedIn || opts.headers.Cookie ? { headers: { 'Set-Cookie': 'device=fixture' } } : {});
    });
    const open = () => resolveRoom(platform, '42', { metadataOnly: platform !== 'douyin' });
    await accounts.saveAccount(platform, 'first=fixture');
    await open();
    assert.match(seen.at(-1), /first=/);
    await accounts.saveAccount(platform, 'second=fixture');
    await open();
    assert.match(seen.at(-1), /second=/);
    assert.doesNotMatch(seen.at(-1), /first=/);
    hold = true;
    const pending = open();
    await started.promise;
    await accounts.removeAccount(platform);
    signedIn = false;
    delayed.resolve();
    await assert.rejects(pending, { code: 'SESSION_CHANGED' });
    seen.length = 0;
    await open();
    assert.doesNotMatch(seen.join(';'), /first=|second=|device=/);
  });
}

test('拒绝写入、替换中断不会发布未落盘的账号，队列可继续', async t => {
  await accounts.saveAccount('huya', 'initial=fixture');
  for (const method of ['writeFile', 'rename']) {
    t.mock.method(fs, method, async () => { throw Error('模拟中断'); }, { times: 1 });
    await assert.rejects(accounts.saveAccount('huya', 'wrong=fixture'));
    assert.equal(accounts.getCookie('huya'), 'initial=fixture');
    assert.equal((await import('../server/accounts.js?' + method)).getCookie('huya'), 'initial=fixture');
  }
  await Promise.all(platforms.map(p => accounts.saveAccount(p, 'saved=fixture')));
  const restart = await import('../server/accounts.js?restart');
  for (const p of platforms) assert.equal(restart.getCookie(p), 'saved=fixture');
  assert.deepEqual(await fs.readdir(dir), ['accounts.json']);
});

test('抖音拒绝异房、未知状态与业务错误', async t => {
  let body;
  t.mock.method(globalThis, 'fetch', async url => new URL(url).pathname.endsWith('/enter/') ? Response.json(body) : new Response(''));
  for (body of [
    { data: { data: [{ web_rid: '43', status: 4 }] } },
    { data: { data: [{ status: 99 }] } },
    { status_code: 123, data: { data: [{ status: 2 }] } },
  ]) await assert.rejects(resolveRoom('douyin', '42', { metadataOnly: true }), { retryable: false });
});

test('损坏的账号文件不被覆盖，普通数据从有效备份恢复且不包含账号', async () => {
  const file = name => path.join(dir, name + '.json');
  await fs.writeFile(file('accounts'), '{');
  const damaged = await import('../server/accounts.js?damaged');
  await assert.rejects(damaged.saveAccount('huya', 'wrong=fixture'), /读取失败/);
  assert.equal(await fs.readFile(file('accounts'), 'utf8'), '{');
  await fs.writeFile(file('accounts'), JSON.stringify(Object.fromEntries(platforms.map(p => [p, accounts.getAccount(p)]))));

  const store = await import('../server/store.js?initial');
  const prefs = await import('../server/prefs.js?initial');
  await store.addRoom({ platform: 'huya', roomId: '42', title: '有效' });
  await store.updateRoom('huya:42', { title: '新值' });
  await prefs.patchPrefs('huya:42', { muted: true });
  await prefs.patchPrefs('huya:42', { muted: false });
  for (const name of ['rooms', 'prefs']) {
    assert.doesNotMatch(await fs.readFile(file(name) + '.bak', 'utf8'), /cookie|fixture/);
    await fs.writeFile(file(name), '{');
  }
  const restored = await import('../server/store.js?restored');
  const settings = await import('../server/prefs.js?restored');
  assert.equal((await restored.getRoom('huya:42')).title, '有效');
  assert.equal((await settings.getPrefs('huya:42')).muted, true);
  await restored.updateRoom('huya:42', { pinned: true });
  await settings.patchPrefs('huya:42', { volume: .4 });
  for (const name of ['rooms', 'prefs']) {
    JSON.parse(await fs.readFile(file(name) + '.bak', 'utf8'));
  }
});

async function local(t, douyinShadow) {
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0, douyinShadow });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = fetch;
  return (route, method = 'GET', body) => request('http://127.0.0.1:' + port + route, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('账号查询迟于退出不能恢复账号，删除写盘失败明确返回失败', async t => {
  const api = await local(t);
  const route = '/api/accounts/bilibili';
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => {
    started.resolve();
    await reply.promise;
    return Response.json({ code: 0, data: { isLogin: true, uname: '旧账号' } });
  });
  const slow = api(route, 'POST', { cookie: 'old=fixture' });
  await started.promise;
  assert.equal((await api(route, 'DELETE')).status, 200);
  reply.resolve();
  assert.equal((await slow).status, 409);
  assert.equal(accounts.getCookie('bilibili'), '');
  await accounts.saveAccount('bilibili', 'new=fixture');
  t.mock.method(fs, 'rename', async () => { throw Error('模拟写失败'); }, { times: 1 });
  assert.equal((await api(route, 'DELETE')).status, 500);
  assert.equal(accounts.getCookie('bilibili'), 'new=fixture');
});

test('后发的强制解析优先，缓存命中不重写目录，退出后旧播放地址失效', async t => {
  const api = await local(t);
  const store = await import('../server/store.js');
  const key = 'huya:42';
  await store.addRoom({ platform: 'huya', roomId: '42' });
  const route = '/api/resolve?platform=huya&room=42';
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  let calls = 0;
  t.mock.method(PLATFORMS.huya, 'resolve', async roomId => {
    const title = ++calls === 1 ? '旧' : '新';
    if (title === '旧') {
      started.resolve();
      await reply.promise;
    }
    return { roomId, live: true, title, streams: [{ type: 'flv', url: 'https://example.invalid/mock.flv' }] };
  });
  const slow = api(route);
  await started.promise;
  const data = await (await api(route + '&fresh=1')).json();
  reply.resolve();
  assert.equal((await (await slow).json()).code, 'ROOM_CHANGED');
  assert.equal((await store.getRoom(key)).title, '新');
  const before = await store.getRoom(key);
  await api(route);
  assert.equal(await store.getRoom(key), before);
  assert.equal(calls, 2);
  await accounts.removeAccount('huya');
  assert.equal((await api(data.streams[0].url)).status, 410);
  await api(route);
  assert.equal(calls, 3);
});

test('抖音同页冲突、关闭重开、异房和访问受限都不会复用旧流', async t => {
  let generation = 1, page = true;
  const api = await local(t, {
    playbackSession: () => generation, playbackState: () => page, isBlocked: () => false,
  });
  const store = await import('../server/store.js');
  const { room } = await store.addRoom({ platform: 'douyin', roomId: '42', anchor: '保留资料' });
  const route = '/api/resolve?platform=douyin&room=42';
  const read = async () => (await api(route)).json();
  let response = { roomId: '42', live: true, streams: [{ type: 'flv', url: 'https://example.invalid/mock.flv' }] };
  const delayed = Promise.withResolvers();
  let calls = 0;
  t.mock.method(PLATFORMS.douyin, 'resolve', async () => {
    calls++;
    if (response instanceof Promise) delayed.resolve();
    if (response instanceof Error) throw response;
    return response;
  });
  assert.equal((await read()).live, true);
  page = false;
  assert.equal((await read()).code, 'STATUS_CONFLICT');
  const before = await store.getRoom(room.key);
  assert.equal(before.status, 'unknown');
  response = { roomId: '43', live: false, anchor: '其他房间' };
  assert.equal((await read()).code, 'ROOM_MISMATCH');
  assert.equal(await store.getRoom(room.key), before);
  const pending = Promise.withResolvers();
  response = pending.promise;
  const slow = read();
  await delayed.promise;
  generation++;
  pending.resolve({ roomId: '42', live: false });
  assert.equal((await slow).code, 'ROOM_CHANGED');
  for (const [code, status] of [['DOUYIN_NO_STREAM', 'no_stream'], ['DOUYIN_RATE_LIMIT', 'restricted']]) {
    response = Object.assign(Error('模拟'), { code, retryable: false });
    assert.equal((await read()).code, code);
    const saved = await store.getRoom(room.key);
    assert.equal(saved.status, status);
    assert.equal(saved.anchor, '保留资料');
  }
  await store.updateRoom(room.key, { lastChecked: 1 });
  const count = calls;
  t.mock.method(PLATFORMS.huya, 'resolve', async roomId => ({ roomId, live: false }));
  await api('/api/rooms/refresh', 'POST', {});
  assert.equal(calls, count);
});

test('别名仅接受对应平台的映射依据', async t => {
  for (const platform of platforms) {
    const data = { platform, roomId: '43', live: false };
    t.mock.method(PLATFORMS[platform], 'resolve', async () => data);
    await assert.rejects(resolveRoom(platform, '42'), { code: 'ROOM_MISMATCH' });
    data[platform === 'bilibili' ? 'shortId' : 'alias'] = '42';
    if (platform === 'douyin') await assert.rejects(resolveRoom(platform, '42'), { code: 'ROOM_MISMATCH' });
    else assert.equal((await resolveRoom(platform, '42')).roomId, '43');
  }
});

test('四平台模拟响应只接受明示映射，异常身份在请求播放地址前停止', async t => {
  const requested = '42';
  let mapped = true;
  const unexpected = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = new URL(url);
    const alias = mapped ? requested : '99';
    if (pathname.endsWith('/spi') || pathname === '/' || pathname === '/42') return Response.json({});
    if (pathname.endsWith('/room_init')) return Response.json({ code: 0, data: { room_id: 43 } });
    if (pathname.endsWith('/get_info')) return Response.json({ code: 0, data: { room_id: 43, short_id: alias, live_status: 1 } });
    if (pathname === '/cache.php') return Response.json({ status: 200,
      data: { liveStatus: 'ON', liveData: { profileRoom: 43, privateHost: alias } } });
    if (pathname === '/betard/42') return Response.json({ room: { room_id: 43, show_id: alias, show_status: 1 } });
    if (pathname.endsWith('/enter/')) return Response.json({ data: { data: [{ web_rid: alias, status: 2 }] } });
    unexpected.push(pathname);
    throw Error('不应取流');
  });
  for (const p of platforms) {
    const data = await resolveRoom(p, requested, { metadataOnly: true });
    assert.equal(data.roomId, p === 'douyin' ? requested : '43');
  }
  mapped = false;
  for (const p of platforms) await assert.rejects(resolveRoom(p, requested), { code: 'ROOM_MISMATCH' });
  assert.deepEqual(unexpected, []);
});
