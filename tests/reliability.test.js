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
