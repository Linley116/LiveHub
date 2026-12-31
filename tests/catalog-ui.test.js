import test from 'node:test';
import assert from 'node:assert/strict';
import { source } from './web-source.js';
import { runInNewContext } from 'node:vm';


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
  const stale = renderCard({ ...room, live: true, online: 50, lastError: '模拟刷新失败' });
  assert.match(stale, /live-state is-pending/);
  assert.doesNotMatch(stale, /live-state is-live|cover-audience/);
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

test('目录只优先加载前三张封面，后续懒加载，观看时不抢占带宽', () => {
  const { renderCard, state } = runInNewContext(source + '\n({renderCard,state})', {
    window: { matchMedia: () => ({}) },
  });
  const room = { key: 'mock', platform: 'huya', cover: '/cover' };
  assert.match(renderCard(room, 2), /loading="eager" fetchpriority="high"/);
  assert.match(renderCard(room, 3), /loading="lazy"/);
  state.currentRoom = room;
  assert.doesNotMatch(renderCard(room, 0), /fetchpriority="high"/);
});

test('增量刷新跳过新鲜、后台和观看中的目录，过期房间触发一次刷新', async () => {
  const calls = [], document = { hidden: false };
  const { refreshDueRooms, state } = runInNewContext(source + `
    refreshRooms = opts => calls.push(opts);
    ({ refreshDueRooms, state })
  `, { document, calls, Date: { now: () => 100_000 }, window: { matchMedia: () => ({}) } });
  state.rooms = [{ lastChecked: 85_000 }];
  refreshDueRooms();
  state.rooms.push({ lastChecked: 30_000 });
  document.hidden = true;
  refreshDueRooms();
  document.hidden = false;
  state.currentRoom = state.rooms[0];
  refreshDueRooms();
  assert.equal(calls.length, 0);
  state.currentRoom = null;
  refreshDueRooms();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].silent, true);
});

test('增量刷新复用未变卡片，开播重排、修改人气和移除房间不丢失顺序', () => {
  const children = [];
  function node(key) {
    const badge = { firstChild: { textContent: '1' } };
    return {
      key, badge,
      remove() { if (children.includes(this)) children.splice(children.indexOf(this), 1); },
      querySelector(sel) { return sel === '.cover-audience' ? badge : { dataset: { roomKey: key } }; },
    };
  }
  const grid = { children, insertBefore(card, at) {
    card.remove();
    children.splice(at ? children.indexOf(at) : children.length, 0, card);
  } };
  const a = node('a'), b = node('b'), c = node('c');
  children.push(a, b, c, node('removed'));
  const document = { createElement: () => ({
    set innerHTML(html) { this.content = { firstElementChild: node(html.match(/data-room-key="([^"]+)"/)[1]) }; },
  }) };
  const { patchCards } = runInNewContext(source + '\n({ patchCards })', {
    window: { matchMedia: () => ({}) }, document,
  });
  const rooms = ['c', 'b', 'a'].map(key => ({ key, platform: 'huya', live: true, online: 20 }));
  const old = new Map(rooms.map(room => [room.key, { ...room, online: 1 }]));
  patchCards(grid, rooms, { old, changed: new Set(['b']) });
  assert.deepEqual(children.map(card => card.key), ['c', 'b', 'a']);
  assert.equal(children[0], c);
  assert.notEqual(children[1], b);
  assert.equal(children[2], a);
  assert.equal(a.badge.firstChild.textContent, '20');
});

test('自动刷新先展示快房间，按钮不转圈，迟到结果不能覆盖进房后的更新', async () => {
  const room = { key: 'demo', live: false, lastChecked: 1 };
  const slow = { key: 'slow', live: false, lastChecked: 1 };
  let feed;
  const stream = new ReadableStream({ start(controller) { feed = controller; } });
  const send = data => feed.enqueue(new TextEncoder().encode(JSON.stringify(data) + '\n'));
  const painted = Promise.withResolvers();
  const { refreshRooms, state } = runInNewContext(source + `
    state.rooms = initial;
    updateRefreshUi = () => {};
    updateCatalog = notify;
    ({refreshRooms, state})
  `, {
    window: { matchMedia: () => ({}) }, initial: [room, slow],
    notify: () => painted.resolve(), TextDecoderStream, setTimeout, clearTimeout,
    fetch: async () => new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } }),
  });
  const done = refreshRooms();
  const first = { ...room, live: true, lastChecked: 2 };
  send({ room: first });
  await painted.promise;
  assert.equal(state.refreshSpinning, false);
  assert.equal(state.rooms[0].live, true);
  assert.equal(state.rooms[1].live, false);
  Object.assign(state.rooms[0], { live: false, lastChecked: 3 });
  send({ rooms: [first, { ...slow, live: true, lastChecked: 2 }] });
  feed.close();
  await done;
  assert.equal(state.rooms[0].lastChecked, 3);
  assert.equal(state.rooms[1].live, true);
});

test('移除筛选平台的最后一个房间后自动返回全部平台', () => {
  const filters = { querySelectorAll: () => [] };
  const ui = runInNewContext(source + '\n({state, renderPlatformFilters, getVisibleRooms})', {
    window: { matchMedia: () => ({}) }, document: { querySelector: () => filters },
  });
  ui.state.rooms = [{platform:'huya', key:'huya:1'}];
  ui.state.platform = 'douyin';
  ui.renderPlatformFilters();
  assert.equal(ui.state.platform, 'all');
  assert.equal(ui.getVisibleRooms().length, 1);
});

test('播放快捷键不占用输入框、组合键、原生按钮空格或重试中的播放操作', () => {
  const { playbackShortcut, player } = runInNewContext(source + '\n({playbackShortcut, player})', {
    window: { matchMedia: () => ({}) },
  });
  const press = (key, tag = 'body', props = {}) => playbackShortcut({
    key, target: {closest: selector => selector.split(',').includes(tag)}, ...props,
  });
  assert.equal(press('m'), '#toggleSound');
  assert.equal(press('f'), '#toggleFullscreen');
  assert.equal(press('d'), '#toggleOverlay');
  assert.equal(press('d','input'), undefined);
  assert.equal(press('f','body',{ctrlKey:true}), undefined);
  assert.equal(press('m','body',{repeat:true}), undefined);
  assert.equal(press('ArrowDown','input'), undefined);
  assert.equal(press('ArrowUp'), 0.05);
  assert.equal(press(' ','button'), undefined);
  assert.equal(press(' '), '#togglePlay');
  player.phase = 'resolving';
  assert.equal(press(' '), undefined);
});
