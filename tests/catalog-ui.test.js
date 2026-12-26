import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8').replace(/\ninit\(\);\s*$/, '');

test('导入后显示完整目录，平台切换、资料补全及重复导入不锁定主播', async () => {
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { classList: { add() {} } });
    return nodes.get(key);
  };
  const buttons = ['all', 'huya', 'douyin'].map(platform => ({
    dataset: { platform }, addEventListener(_, handler) { this.click = handler; },
  }));
  node('#platformFilters').querySelectorAll = () => buttons;
  const room = { key: 'douyin:99', platform: 'douyin', roomId: '99', added: true, pending: true };
  const ui = runInNewContext(source + `
    render = () => { renderPlatformFilters(); renderRooms(); };
    ({ state, addRoom, getVisibleRooms, renderCard })
  `, {
    window: { matchMedia: () => ({}) }, document: { querySelector: node },
    fetch: async () => Response.json(room), setTimeout() {}, clearTimeout() {},
  });
  const { state, addRoom, getVisibleRooms, renderCard } = ui;
  state.rooms = Array.from({ length: 13 }, (_, i) => ({ platform: 'huya', roomId: String(i),
    key: 'huya:' + i, anchor: '模拟' + i }));
  state.query = node('#searchInput').value = '旧查询';
  await addRoom('douyin 99');
  assert.equal(node('#searchInput').value, '');
  assert.equal(getVisibleRooms().length, 14);
  buttons[1].click();
  assert.equal(getVisibleRooms().length, 13);
  buttons[0].click();
  assert.equal(getVisibleRooms().length, 14);
  assert.match(renderCard({ ...room, live: true }), /live-state is-live/);
  assert.match(renderCard(room), /资料待更新/);
  state.rooms.at(-1).anchor = '恢复昵称';
  buttons[0].click();
  assert.equal(getVisibleRooms().length, 14);
  Object.assign(room, { added: false, anchor: '恢复昵称' });
  await addRoom('douyin 99');
  assert.equal(getVisibleRooms().length, 14);
  assert.match(node('#toast').textContent, /资料暂未更新/);
  state.query = '恢复昵称';
  assert.equal(getVisibleRooms().length, 1);
});

test('备用封面成功后切回目录不会重复等待坏地址，主图更新或过期后恢复原顺序', () => {
  let now = 0;
  const { renderCard, coverFailed, coverLoaded } = runInNewContext(source + '\n({renderCard,coverFailed,coverLoaded})', {
    window: { matchMedia: () => ({}) }, Date: { now: () => now },
  });
  const room = { platform: 'douyin', roomId: 'demo', key: 'douyin:demo', cover: '/a', coverAlt: '/b' };
  const img = { dataset: { primary: '/a', backup: '/b' }, previousElementSibling: {},
    getAttribute() { return this.src; }, remove() { this.removed = true; } };
  coverFailed(img);
  assert.equal(img.src, '/b');
  assert.match(renderCard(room), /room-cover-image" src="\/a"/);
  coverLoaded(img);
  assert.equal(img.previousElementSibling.hidden, true);
  assert.match(renderCard(room), /room-cover-image" src="\/b" data-primary="\/a" data-backup="\/a"/);
  assert.match(renderCard({ ...room, cover: '/new' }), /room-cover-image" src="\/new"/);
  now = 300001;
  assert.match(renderCard(room), /room-cover-image" src="\/a"/);
  coverFailed(img);
  assert.ok(img.removed);
});

test('手动刷新修复已移除图片，静默刷新相同数据不重建卡片', async () => {
  const rooms = [{ platform: 'douyin', roomId: 'demo', cover: '/cover' }];
  let renders = 0;
  const { refreshRooms } = runInNewContext(source + `
    state.rooms = initial;
    render = draw;
    updateRefreshUi = renderHeaderNote = () => {};
    ({ refreshRooms })
  `, {
    window: { matchMedia: () => ({}) }, initial: rooms, draw: () => renders++,
    fetch: async () => Response.json({ rooms }),
  });
  await refreshRooms();
  assert.equal(renders, 0);
  await refreshRooms({ force: true });
  assert.equal(renders, 1);
});
