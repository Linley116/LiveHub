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
    const open = () => resolveRoom(platform, '42', { metadataOnly: true });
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
