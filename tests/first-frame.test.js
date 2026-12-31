import test from 'node:test';
import assert from 'node:assert/strict';
import { source } from './web-source.js';
import { getEventListeners } from 'node:events';
import { runInNewContext } from 'node:vm';
import { FIRST_FRAME_FIELDS, sanitizeFirstFrame } from '../server/diagnostics.js';


const ALLOWED_KEYS = [...FIRST_FRAME_FIELDS].sort();

function makeNode(extra = {}) {
  const target = new EventTarget();
  const classes = new Set();
  const attrs = new Map();
  return Object.assign(target, {
    textContent: '',
    innerHTML: '',
    value: '',
    hidden: false,
    disabled: false,
    dataset: {},
    style: { setProperty() {} },
    classList: {
      add(...names) { names.forEach(n => classes.add(n)); },
      remove(...names) { names.forEach(n => classes.delete(n)); },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains(name) { return classes.has(name); },
    },
    replaceChildren() {},
    querySelector() { return makeNode(); },
    querySelectorAll() { return []; },
    closest() { return null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild() {},
    remove() {},
    ...extra,
  });
}

function createFixture({ rvfc = true, online = true, onFetch } = {}) {
  let perfNow = 1000;
  let wallNow = 1_700_000_000_000;
  let nextTimerId = 1;
  let nextFrameId = 1;
  const timers = new Map();
  const frames = new Map();
  const cancelledFrames = [];
  const diagnostics = [];
  const resolveCalls = [];
  const nodes = new Map();
  const sidebarButtons = new Map();

  const getNode = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, makeNode());
    return nodes.get(sel);
  };

  const video = Object.assign(new EventTarget(), {
    paused: true,
    readyState: 0,
    currentTime: 0,
    duration: Infinity,
    volume: 1,
    muted: true,
    videoWidth: 0,
    videoHeight: 0,
    currentSrc: '',
    buffered: { length: 0, end: () => 0 },
    playCalls: 0,
    pause() { this.paused = true; },
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    load() {},
    removeAttribute() { this.currentSrc = ''; },
    getVideoPlaybackQuality: () => ({ droppedVideoFrames: 0 }),
  });
  if (rvfc) {
    video.requestVideoFrameCallback = (fn) => {
      const id = nextFrameId++;
      frames.set(id, fn);
      return id;
    };
    video.cancelVideoFrameCallback = (id) => {
      cancelledFrames.push(id);
      frames.delete(id);
    };
  }
  nodes.set('#watchVideo', video);

  const location = {
    _hash: '',
    get hash() { return this._hash; },
    set hash(v) { this._hash = v; },
  };
  const win = Object.assign(new EventTarget(), {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  });
  const nav = { onLine: online };
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    documentElement: { dataset: {} },
    querySelector: (sel) => getNode(sel),
    querySelectorAll: (sel) => {
      if (sel === '#favItems [data-creator], #streamerList [data-creator]') {
        return [...sidebarButtons.values()];
      }
      return [];
    },
    getElementById: (id) => getNode('#' + id),
    addEventListener() {},
    removeEventListener() {},
    createElement: () => makeNode(),
    head: { append() {} },
  };

  const schedule = (interval) => (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, ms, at: perfNow + ms, interval });
    return id;
  };
  const cancel = (id) => timers.delete(id);

  const fetchImpl = async (url, options = {}) => {
    const str = String(url);
    if (str === '/api/prefs') {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (str === '/api/diagnostics') {
      diagnostics.push(JSON.parse(options.body));
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (str.startsWith('/api/resolve')) {
      resolveCalls.push({ url: str, at: perfNow, signal: options.signal });
    }
    if (onFetch) return onFetch(str, options);
    return new Response(JSON.stringify({ error: 'unexpected fetch' }), { status: 500 });
  };

  class FakeEventSource extends EventTarget {
    close() {}
  }

  const env = {
    AbortController,
    Event,
    EventTarget,
    Response,
    Headers,
    URL,
    TypeError,
    console: { log() {}, info() {}, warn() {}, error() {} },
    queueMicrotask,
    requestAnimationFrame: (fn) => fn(),
    localStorage: { getItem: () => null, setItem() {} },
    performance: { now: () => perfNow },
    Date: { now: () => wallNow },
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 720,
    navigator: nav,
    window: win,
    document: doc,
    EventSource: FakeEventSource,
    location,
    setTimeout: schedule(false),
    clearTimeout: cancel,
    setInterval: schedule(true),
    clearInterval: cancel,
    fetch: fetchImpl,
  };

  const exportsExpr = `({
    player, state, danmaku, enterWatchRoom, loadWatchRoom, stopWatchRoom,
    handleRoute, handleRoomGridClick, bindCreatorEvents,
    playStream, reconnectLiveStream, startStallProbe, stopStallProbe,
    creatorKey,
  })`;
  const app = runInNewContext(source + '\n' + exportsExpr, env);
  env.loadEngine = async () => {};
  env.bindPlaybackRecovery();
  getNode('#watchPage').hidden = true;
  getNode('#catalog').hidden = false;

  const setRooms = (rooms) => {
    app.state.rooms = rooms;
    sidebarButtons.clear();
    for (const room of rooms) {
      const btn = makeNode({ dataset: { creator: app.creatorKey(room) } });
      sidebarButtons.set(room.key, btn);
    }
    app.bindCreatorEvents();
  };

  const flush = async (turns = 8) => {
    for (let i = 0; i < turns; i++) await new Promise(r => setImmediate(r));
  };

  const advanceBy = async (ms) => {
    const target = perfNow + ms;
    while (true) {
      const next = [...timers.values()]
        .filter(t => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      const delta = next.at - perfNow;
      perfNow = next.at;
      wallNow += delta;
      if (next.interval) next.at += next.ms;
      else timers.delete(next.id);
      next.fn();
      await flush();
    }
    if (target > perfNow) {
      const rest = target - perfNow;
      perfNow = target;
      wallNow += rest;
    }
    await flush();
  };

  const clickCard = (roomKey, { button = 0, metaKey = false, ctrlKey = false, href } = {}) => {
    const link = makeNode({ dataset: { roomKey } });
    link.setAttribute('href', href ?? `#/room/${encodeURIComponent(roomKey)}`);
    const ev = {
      defaultPrevented: false,
      button,
      metaKey,
      ctrlKey,
      shiftKey: false,
      altKey: false,
      target: {
        closest(sel) {
          if (sel === '.room-card-link') return link;
          return null;
        },
      },
    };
    app.handleRoomGridClick(ev);
    location.hash = link.getAttribute('href');
  };

  const clickSidebar = (roomKey) => {
    const btn = sidebarButtons.get(roomKey);
    assert.ok(btn, `sidebar button missing for ${roomKey}`);
    btn.dispatchEvent(new Event('click'));
  };

  const firstFrames = () => diagnostics.filter(d => d.kind === 'first_frame');

  const fireFrame = (id, ts = perfNow, presentationTime, presentedFrames = 1) => {
    const fn = frames.get(id);
    assert.ok(fn, `frame callback ${id} not found`);
    frames.delete(id);
    fn(ts, { presentedFrames, presentationTime });
  };

  // 第一个 rVFC 通常属于 startFrameProbe（逐帧卡顿采样），后续才是首帧探针
  const findFirstFrameId = () => [...frames.keys()].at(-1);

  return {
    ...app,
    sidebarButtons,
    env,
    win,
    nav,
    video,
    frames,
    timers,
    cancelledFrames,
    diagnostics,
    firstFrames,
    resolveCalls,
    location,
    getNode,
    setRooms,
    flush,
    advanceBy,
    clickCard,
    clickSidebar,
    fireFrame,
    findFirstFrameId,
    setNow: (ms) => { wallNow += (ms - perfNow); perfNow = ms; },
    now: () => perfNow,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function installFakeFlv(env) {
  const instances = [];
  env.mpegts = env.window.mpegts = {
    BaseLoader: class {},
    ErrorTypes: { NETWORK_ERROR: 'NetworkError', MEDIA_ERROR: 'MediaError' },
    Events: { ERROR: 'error', MEDIA_INFO: 'media_info' },
    isSupported: () => true,
    createPlayer: () => {
      const handlers = new Map();
      const inst = {
        destroyed: false,
        attachMediaElement() {},
        load() {},
        pause() {},
        unload() {},
        detachMediaElement() {},
        destroy() { this.destroyed = true; },
        on(event, fn) { handlers.set(event, fn); },
        emit(event, ...args) { handlers.get(event)?.(...args); },
      };
      instances.push(inst);
      return inst;
    },
  };
  return instances;
}

function installFakeHls(env) {
  const instances = [];
  class FakeHls {
    static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest_parsed' };
    static isSupported() { return true; }
    constructor() {
      this.handlers = new Map();
      this.destroyed = false;
      instances.push(this);
    }
    loadSource() {}
    attachMedia() {}
    on(event, fn) { this.handlers.set(event, fn); }
    emit(event, ...args) { this.handlers.get(event)?.(...args); }
    destroy() { this.destroyed = true; }
  }
  env.Hls = env.window.Hls = FakeHls;
  return instances;
}

test('目录卡片点击 -> FLV 首帧（rVFC）：准确拆分阶段耗时，且不把 MEDIA_INFO/play/playing 当首帧', async () => {
  let resolveFinish;
  const f = createFixture({
    onFetch: () => new Promise(resolve => { resolveFinish = resolve; }),
  });
  const flvs = installFakeFlv(f.env);
  f.setRooms([{ platform: 'huya', roomId: '1001', key: 'huya:1001', anchor: '主播甲', live: true }]);

  // t=1000 点击卡片
  f.clickCard('huya:1001');
  // t=1025 hashchange 触发路由
  f.setNow(1025);
  const routeTask = f.handleRoute();
  await f.flush();

  // 解析期间不能有记录
  assert.equal(f.firstFrames().length, 0);

  // t=1180 解析返回可播地址
  f.setNow(1180);
  resolveFinish(jsonResponse({
    live: true,
    streams: [{ type: 'flv', url: '/api/proxy?secret=should-not-leak', name: '主线' }],
  }));
  await routeTask;
  await f.flush();

  // 拿到地址、MEDIA_INFO、play()、playing 都不能提前记为首帧
  flvs[0].emit('media_info');
  f.video.dispatchEvent(new Event('playing'));
  await f.flush();
  assert.equal(f.firstFrames().length, 0);
  assert.ok(f.video.playCalls >= 1);

  // t=1430 rVFC 确认真实首帧
  f.setNow(1430);
  f.fireFrame(f.findFirstFrameId());
  await f.flush();

  assert.equal(f.firstFrames().length, 1);
  const rec = f.firstFrames()[0];
  assert.deepEqual(Object.keys(rec).sort(), ALLOWED_KEYS);
  assert.deepEqual(rec, {
    kind: 'first_frame',
    platform: 'huya',
    protocol: 'flv',
    origin: 'card',
    method: 'rvfc',
    retried: false,
    retries: 0,
    prepMs: 25,
    resolveMs: 155,
    waitMs: 250,
    totalMs: 430,
  });
});

test('观看页侧栏切台 -> HLS 首帧（rVFC）：记录 sidebar 起点且不把 MANIFEST_PARSED/loadedmetadata 当首帧', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url.includes('room=2002')) {
        f.setNow(f.now() + 90);
        return jsonResponse({ live: true, streams: [{ type: 'hls', url: '/room2.m3u8' }] });
      }
      return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/room1.flv' }] });
    },
  });
  installFakeFlv(f.env);
  const hlss = installFakeHls(f.env);
  const room1 = { platform: 'huya', roomId: '1001', key: 'huya:1001', anchor: '甲', live: true };
  const room2 = { platform: 'bilibili', roomId: '2002', key: 'bilibili:2002', anchor: '乙', live: true };
  f.setRooms([room1, room2]);

  await f.enterWatchRoom(room1);
  await f.flush();
  f.fireFrame(f.findFirstFrameId());
  await f.flush();
  assert.equal(f.firstFrames().length, 1);
  assert.equal(f.firstFrames()[0].origin, 'route');

  // 观看页侧栏切台到 B 站 HLS
  f.setNow(2000);
  f.clickSidebar('bilibili:2002');
  f.setNow(2015);
  await f.handleRoute();
  await f.flush();

  hlss[0].emit('manifest_parsed');
  f.video.dispatchEvent(new Event('loadedmetadata'));
  f.video.dispatchEvent(new Event('playing'));
  await f.flush();
  assert.equal(f.firstFrames().length, 1);

  f.setNow(2305);
  f.fireFrame(f.findFirstFrameId());
  await f.flush();
  assert.equal(f.firstFrames().length, 2);
  assert.deepEqual(f.firstFrames()[1], {
    kind: 'first_frame',
    platform: 'bilibili',
    protocol: 'hls',
    origin: 'sidebar',
    method: 'rvfc',
    retried: false,
    retries: 0,
    prepMs: 15,
    resolveMs: 90,
    waitMs: 200,
    totalMs: 305,
  });
});

test('无 requestVideoFrameCallback 时降级采样：需同时满足 playing 和 readyState >= 2，并单独标记 fallback', async () => {
  // 场景 A：playing 时 readyState=1，之后 loadeddata 才变为 readyState=2
  const fA = createFixture({
    rvfc: false,
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'hls', url: '/a.m3u8' }] }),
  });
  const hlssA = installFakeHls(fA.env);
  fA.setRooms([{ platform: 'douyin', roomId: '1', key: 'douyin:1', live: true }]);
  fA.clickCard('douyin:1');
  await fA.handleRoute();
  await fA.flush();

  hlssA[0].emit('manifest_parsed');
  fA.video.readyState = 1;
  fA.video.dispatchEvent(new Event('loadedmetadata'));
  fA.video.dispatchEvent(new Event('playing'));
  await fA.flush();
  assert.equal(fA.firstFrames().length, 0);

  fA.setNow(1120);
  fA.video.readyState = 2;
  fA.video.dispatchEvent(new Event('loadeddata'));
  await fA.flush();
  assert.equal(fA.firstFrames().length, 1);
  assert.equal(fA.firstFrames()[0].method, 'fallback');
  assert.equal(fA.firstFrames()[0].protocol, 'hls');
  assert.equal(fA.firstFrames()[0].totalMs, 120);
  // 确认后立即移除 fallback 监听
  assert.equal(getEventListeners(fA.video, 'loadeddata').length, 0);

  // 场景 B：loadeddata 先于 playing，不能提前记录
  const fB = createFixture({
    rvfc: false,
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/b.flv' }] }),
  });
  installFakeFlv(fB.env);
  fB.setRooms([{ platform: 'douyu', roomId: '2', key: 'douyu:2', live: true }]);
  fB.clickCard('douyu:2');
  await fB.handleRoute();
  await fB.flush();

  fB.video.readyState = 2;
  fB.video.dispatchEvent(new Event('loadeddata'));
  await fB.flush();
  assert.equal(fB.firstFrames().length, 0);

  fB.setNow(1080);
  fB.video.dispatchEvent(new Event('playing'));
  await fB.flush();
  assert.equal(fB.firstFrames().length, 1);
  assert.equal(fB.firstFrames()[0].method, 'fallback');
  assert.equal(fB.firstFrames()[0].protocol, 'flv');
  assert.equal(fB.firstFrames()[0].totalMs, 80);
});

test('无效操作、重复选择与过期点击不残留旧时间戳，后续路由标记为 route', async () => {
  const f = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/ok.flv' }] }),
  });
  installFakeFlv(f.env);
  const room1 = { platform: 'huya', roomId: '1', key: 'huya:1', anchor: '甲', live: true };
  const room2 = { platform: 'douyu', roomId: '2', key: 'douyu:2', anchor: '乙', live: true };
  f.setRooms([room1, room2]);

  // 1) 修饰键点击 / 不存在的房间
  f.clickCard('huya:1', { ctrlKey: true });
  f.clickCard('huya:nonexistent');
  f.location.hash = '#/room/huya%3A1';
  await f.handleRoute();
  await f.flush();
  f.fireFrame(f.findFirstFrameId());
  await f.flush();
  assert.equal(f.firstFrames()[0].origin, 'route');

  // 2) 重复点击当前正在观看的房间不应留下旧时间，也不重连
  f.clickSidebar('huya:1');
  assert.equal(f.resolveCalls.length, 1);

  // 3) 点击卡片后超时（超过 2s）未完成路由，后续前进后退不沿用旧点击
  f.clickCard('douyu:2');
  f.setNow(f.now() + 2500);
  await f.handleRoute();
  await f.flush();
  f.fireFrame(f.findFirstFrameId());
  await f.flush();
  assert.equal(f.firstFrames().length, 2);
  assert.equal(f.firstFrames()[1].origin, 'route');
  assert.equal(f.firstFrames()[1].totalMs, 0);
});

test('单次进房最多记录一次，暂停再播/重连不重复，且不干扰现有逐帧卡顿采样', async () => {
  const f = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/ok.flv' }] }),
  });
  installFakeFlv(f.env);
  f.setRooms([{ platform: 'huya', roomId: '9', key: 'huya:9', anchor: '甲', live: true }]);

  f.clickCard('huya:9');
  await f.handleRoute();
  await f.flush();

  // 记录掉帧采样循环的帧回调 ID
  const stallIds = [...f.frames.keys()].slice(0, -1);
  assert.equal(stallIds.length, 1);
  const firstFrameId = f.findFirstFrameId();
  assert.notEqual(stallIds[0], firstFrameId);

  // 触发一帧掉帧采样（不触发首帧）
  f.fireFrame(stallIds[0], 1100);
  const nextStallId = [...f.frames.keys()].find(id => id !== firstFrameId);
  f.fireFrame(nextStallId, 1250);
  assert.equal(f.player.frameStats.frames, 1);
  assert.equal(f.player.frameStats.over100, 1);
  assert.equal(f.firstFrames().length, 0);

  // 触发首帧确认，不重置 frameStats 或 diagCount
  f.fireFrame(firstFrameId, 1300);
  await f.flush();
  assert.equal(f.firstFrames().length, 1);
  assert.equal(f.player.frameStats.frames, 1);
  assert.equal(f.player.frameStats.over100, 1);
  assert.equal(f.player.diagCount, 0);

  // 暂停再播放、重连都不再记录第二次首帧
  f.video.dispatchEvent(new Event('pause'));
  f.video.dispatchEvent(new Event('playing'));
  await f.reconnectLiveStream('模拟重连', { force: true });
  await f.flush();
  assert.equal(f.player.firstFrameSession, null);
  assert.equal(f.firstFrames().length, 1);
});

test('切台迟到回调与迟到解析不会串房', async () => {
  let resolveA;
  const f = createFixture({
    onFetch: async (url) => {
      if (url.includes('room=A')) return new Promise(r => { resolveA = r; });
      f.setNow(f.now() + 40);
      return jsonResponse({ live: true, streams: [{ type: 'hls', url: '/b.m3u8' }] });
    },
  });
  installFakeFlv(f.env);
  installFakeHls(f.env);
  const roomA = { platform: 'huya', roomId: 'A', key: 'huya:A', anchor: '甲', live: true };
  const roomB = { platform: 'douyin', roomId: 'B', key: 'douyin:B', anchor: '乙', live: true };
  f.setRooms([roomA, roomB]);

  // 房间 A 先发起并在途切到房间 B
  f.clickCard('huya:A');
  const taskA = f.handleRoute();
  await f.flush();

  f.setNow(1050);
  f.clickSidebar('douyin:B');
  await f.handleRoute();
  await f.flush();

  // A 迟到返回不应覆盖 B
  resolveA(jsonResponse({ live: true, streams: [{ type: 'flv', url: '/a.flv' }] }));
  await taskA;
  await f.flush();

  f.setNow(1200);
  f.fireFrame(f.findFirstFrameId());
  await f.flush();
  assert.equal(f.firstFrames().length, 1);
  assert.equal(f.firstFrames()[0].platform, 'douyin');
  assert.equal(f.firstFrames()[0].protocol, 'hls');
  assert.equal(f.firstFrames()[0].origin, 'sidebar');

  // 已挂载引擎后切台：保留旧 rVFC 回调引用并手动晚到执行，不应串房
  const f2 = createFixture({
    onFetch: async (url) => {
      if (url.includes('room=A')) return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/a.flv' }] });
      return jsonResponse({ live: true, streams: [{ type: 'hls', url: '/b.m3u8' }] });
    },
  });
  installFakeFlv(f2.env);
  installFakeHls(f2.env);
  f2.setRooms([roomA, roomB]);
  await f2.enterWatchRoom(roomA);
  await f2.flush();
  const lateAId = f2.findFirstFrameId();
  const lateAFn = f2.frames.get(lateAId);

  await f2.enterWatchRoom(roomB);
  await f2.flush();
  assert.ok(f2.cancelledFrames.includes(lateAId));
  lateAFn(f2.now()); // 模拟浏览器忽略 cancel 晚到回调
  await f2.flush();
  assert.equal(f2.firstFrames().length, 0);

  f2.setNow(f2.now() + 50);
  f2.fireFrame(f2.findFirstFrameId());
  await f2.flush();
  assert.equal(f2.firstFrames().length, 1);
  assert.equal(f2.firstFrames()[0].platform, 'douyin');
});

test('首帧前重试（502 退避与断网恢复）与正常起播分开统计', async () => {
  let count = 0;
  const f = createFixture({
    onFetch: async () => {
      count++;
      if (count === 1) return jsonResponse({ error: 'temp fail' }, 502);
      f.setNow(f.now() + 60);
      return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/retry.flv' }] });
    },
  });
  installFakeFlv(f.env);
  f.setRooms([{ platform: 'huya', roomId: '77', key: 'huya:77', live: true }]);

  // t=1000 点击，t=1010 发起首次解析并 502
  f.clickCard('huya:77');
  f.setNow(1010);
  await f.handleRoute();
  await f.flush();
  assert.equal(f.firstFrames().length, 0);

  // 1500ms 后自动重试（t=2510），解析耗时 60ms（t=2570）
  await f.advanceBy(1500);
  assert.equal(f.resolveCalls.length, 2);

  // 再过 140ms 首帧上屏（t=2710）
  f.setNow(f.now() + 140);
  f.fireFrame(f.findFirstFrameId());
  await f.flush();

  assert.equal(f.firstFrames().length, 1);
  const rec = f.firstFrames()[0];
  assert.equal(rec.retried, true);
  assert.equal(rec.retries, 1);
  assert.equal(rec.prepMs, 10);
  assert.equal(rec.resolveMs, 60);
  assert.equal(rec.waitMs, 140);
  assert.equal(rec.totalMs, 1710);

  // 断网恢复：首次起播前遭遇 offline -> online 后成功出帧也标为 retried
  const f2 = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'hls', url: '/after-online.m3u8' }] }),
  });
  installFakeHls(f2.env);
  f2.setRooms([{ platform: 'douyin', roomId: '88', key: 'douyin:88', live: true }]);
  f2.clickCard('douyin:88');
  await f2.handleRoute();
  await f2.flush();
  f2.nav.onLine = false;
  f2.win.dispatchEvent(new Event('offline'));
  await f2.flush();
  assert.equal(f2.firstFrames().length, 0);

  f2.nav.onLine = true;
  f2.win.dispatchEvent(new Event('online'));
  await f2.flush();
  f2.fireFrame(f2.findFirstFrameId());
  await f2.flush();
  assert.equal(f2.firstFrames().length, 1);
  assert.equal(f2.firstFrames()[0].retried, true);
  assert.ok(f2.firstFrames()[0].retries >= 1);
});

test('未开播、失败、中途退出、手动重载与退出清理均不计成功且不留残留', async () => {
  // 未开播
  const fOff = createFixture({
    onFetch: async () => jsonResponse({ live: false }),
  });
  fOff.setRooms([{ platform: 'huya', roomId: '1', key: 'huya:1', live: false }]);
  await fOff.enterWatchRoom(fOff.state.rooms[0]);
  await fOff.flush();
  assert.equal(fOff.player.firstFrameSession, null);
  assert.equal(fOff.firstFrames().length, 0);

  // 404 失败
  const f404 = createFixture({
    onFetch: async () => jsonResponse({ error: '房间不存在' }, 404),
  });
  f404.setRooms([{ platform: 'bilibili', roomId: '2', key: 'bilibili:2', live: true }]);
  await f404.enterWatchRoom(f404.state.rooms[0]);
  await f404.flush();
  assert.equal(f404.player.firstFrameSession, null);
  assert.equal(f404.firstFrames().length, 0);

  // 首帧前退出房间：取消 rVFC、清空会话与计时器
  const fExit = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/a.flv' }] }),
  });
  installFakeFlv(fExit.env);
  fExit.setRooms([{ platform: 'douyu', roomId: '3', key: 'douyu:3', live: true }]);
  fExit.clickCard('douyu:3');
  await fExit.handleRoute();
  await fExit.advanceBy(0);
  const pendingId = fExit.findFirstFrameId();
  assert.ok(pendingId);
  fExit.stopWatchRoom();
  assert.equal(fExit.player.firstFrameSession, null);
  assert.equal(fExit.frames.size, 0);
  assert.equal(fExit.timers.size, 0);
  assert.ok(fExit.cancelledFrames.includes(pendingId));
  assert.equal(fExit.firstFrames().length, 0);

  // 降级监听在退出时也全部释放
  const fExitFb = createFixture({
    rvfc: false,
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'hls', url: '/a.m3u8' }] }),
  });
  installFakeHls(fExitFb.env);
  fExitFb.setRooms([{ platform: 'douyin', roomId: '4', key: 'douyin:4', live: true }]);
  fExitFb.clickCard('douyin:4');
  await fExitFb.handleRoute();
  await fExitFb.flush();
  assert.equal(getEventListeners(fExitFb.video, 'loadeddata').length, 1);
  fExitFb.stopWatchRoom();
  assert.equal(getEventListeners(fExitFb.video, 'loadeddata').length, 0);
  assert.equal(fExitFb.firstFrames().length, 0);
  // 手动重载会清空首帧会话，避免混合计时
  const fReload = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/a.flv' }] }),
  });
  installFakeFlv(fReload.env);
  fReload.setRooms([{ platform: 'huya', roomId: '5', key: 'huya:5', live: true }]);
  fReload.clickCard('huya:5');
  await fReload.handleRoute();
  await fReload.flush();
  assert.ok(fReload.player.firstFrameSession);
  await fReload.loadWatchRoom(fReload.state.rooms[0], { fresh: true });
  await fReload.flush();
  assert.equal(fReload.player.firstFrameSession, null);
  assert.equal(fReload.firstFrames().length, 0);
});

test('服务端 first_frame 诊断白名单仅保留最少字段并规范化异常值', () => {
  const sanitized = sanitizeFirstFrame({
    kind: 'first_frame',
    platform: 'bilibili',
    protocol: 'hls',
    origin: 'card',
    method: 'rvfc',
    retried: false,
    retries: 0,
    prepMs: 12.34,
    resolveMs: 150.6,
    waitMs: 320.2,
    totalMs: 483.14,
    // 以下隐私和路径字段均应被剥离
    roomId: '999999',
    roomKey: 'bilibili:999999',
    anchor: '测试主播',
    account: 'user-secret',
    url: 'https://example.invalid/live.m3u8',
    path: '/mock/private-file',
    cookie: 'mock-cookie',
    sample: [{ t: 1 }],
  }, { bilibili: {}, huya: {}, douyu: {}, douyin: {} });

  assert.deepEqual(Object.keys(sanitized).sort(), ALLOWED_KEYS);
  assert.deepEqual(sanitized, {
    kind: 'first_frame',
    platform: 'bilibili',
    protocol: 'hls',
    origin: 'card',
    method: 'rvfc',
    retried: false,
    retries: 0,
    prepMs: 12.3,
    resolveMs: 150.6,
    waitMs: 320.2,
    totalMs: 483.1,
  });

  const normalized = sanitizeFirstFrame({
    platform: '__proto__',
    protocol: 'rtmp',
    origin: 'evil',
    method: 'unknown',
    retries: -3,
    prepMs: -1,
    resolveMs: Number.NaN,
    waitMs: Number.POSITIVE_INFINITY,
    totalMs: 'bad',
  }, { bilibili: {}, huya: {}, douyu: {}, douyin: {} });

  assert.deepEqual(normalized, {
    kind: 'first_frame',
    platform: 'unknown',
    protocol: 'unknown',
    origin: 'route',
    method: 'fallback',
    retried: false,
    retries: 0,
    prepMs: 0,
    resolveMs: 0,
    waitMs: 0,
    totalMs: 0,
  });
});

test('进房等待偏好时忽略旧视频错误，保留弹幕、逐帧采样和新流的重连能力', async () => {
  const f = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/test.flv' }] }),
  });
  installFakeFlv(f.env);
  const { promise, resolve } = Promise.withResolvers();
  const fetch = f.env.fetch;
  f.env.fetch = (url, options) => url === '/api/prefs' ? promise : fetch(url, options);
  const entering = f.enterWatchRoom({ platform: 'huya', roomId: '5', key: 'huya:5' });
  await f.flush();
  f.video.dispatchEvent(new Event('error'));
  resolve(jsonResponse({}));
  await entering;
  await f.flush();
  assert.ok(f.danmaku.source);
  assert.ok(f.player.frameStats);
  assert.equal(f.resolveCalls.length, 1);
  assert.doesNotMatch(f.resolveCalls[0].url, /fresh=1/);
  assert.equal(f.player.firstFrameSession.retries, 0);

  f.video.error = { code: 2 };
  f.video.dispatchEvent(new Event('error'));
  await f.flush();
  assert.equal(f.resolveCalls.length, 2);
  assert.match(f.resolveCalls[1].url, /fresh=1/);
  f.stopWatchRoom();
});

test('取流结束时间排除界面绘制，斗鱼已选备用线路仍计入取流', async () => {
  for (const line of [0, 1]) {
    const room = { platform: 'douyu', roomId: '6', key: 'douyu:6' };
    const f = createFixture({
      onFetch: async url => {
        const extra = url.includes('lines=extra');
        f.setNow(f.now() + (extra ? 60 : 100));
        return jsonResponse({
          live: true, hasAlternates: true,
          streams: [{ type: 'flv', lineIndex: extra ? 1 : 0, url: '/test.flv' }],
        });
      },
    });
    installFakeFlv(f.env);
    const fetch = f.env.fetch;
    f.env.fetch = (url, options) => url === '/api/prefs' ? jsonResponse({ [room.key]: { line } }) : fetch(url, options);
    f.env.render = () => f.setNow(f.now() + 125);
    await f.enterWatchRoom(room);
    await f.flush();
    assert.equal(f.player.line, line);
    f.setNow(1400);
    f.fireFrame(f.findFirstFrameId());
    const [rec] = f.firstFrames();
    assert.equal(rec.resolveMs, line ? 160 : 100);
    assert.equal(rec.waitMs, line ? 240 : 300);
    assert.equal(rec.totalMs, 400);
    f.stopWatchRoom();
  }
});

test('主线程繁忙时按首帧提交合成的时间计时，异常时间戳逐级回退', async () => {
  const f = createFixture({
    onFetch: async () => {
      f.setNow(f.now() + 100);
      return jsonResponse({ live: true, streams: [{ type: 'hls', url: '/test.m3u8' }] });
    },
  });
  installFakeHls(f.env);
  for (const [presentation, callback, expected] of [
    [200, 215, 200], [NaN, 220, 220], [50, 230, 230], [650, 240, 240], [NaN, NaN, 500],
  ]) {
    const start = f.now();
    await f.enterWatchRoom({ platform: 'bilibili', roomId: '7', key: 'bilibili:7' });
    await f.flush();
    f.setNow(start + 500);
    f.fireFrame(f.findFirstFrameId(), start + callback, start + presentation);
    const rec = f.firstFrames().at(-1);
    assert.equal(rec.totalMs, expected);
    assert.equal(rec.waitMs, expected - 100);
    f.stopWatchRoom();
  }
});

test('降级采样在 playing 到达时重查就绪状态，恢复后仅上报一次', async () => {
  const f = createFixture({
    rvfc: false,
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'hls', url: '/test.m3u8' }] }),
  });
  installFakeHls(f.env);
  await f.enterWatchRoom({ platform: 'bilibili', roomId: '8', key: 'bilibili:8' });
  await f.flush();
  f.video.readyState = 2;
  f.video.dispatchEvent(new Event('loadeddata'));
  f.video.readyState = 1;
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(f.firstFrames().length, 0);
  f.video.readyState = 3;
  f.video.dispatchEvent(new Event('loadeddata'));
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(f.firstFrames().length, 1);
  assert.equal(f.firstFrames()[0].method, 'fallback');
  assert.equal(getEventListeners(f.video, 'loadeddata').length, 0);
  f.stopWatchRoom();
});

test('快速切台只更新高亮，资料变化仍重绘，迟到结果不能覆盖当前房间', async () => {
  let stale;
  let data = { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] };
  const f = createFixture({ onFetch: url => new URL(url, 'http://localhost').searchParams.get('room') === '1'
    ? new Promise(resolve => { stale = resolve; }) : jsonResponse(data) });
  installFakeFlv(f.env);
  const rooms = [1, 2].map(i => ({
    key: 'huya:' + i, roomId: String(i), platform: 'huya', live: true, anchor: '模拟' + i, pinned: i === 1,
  }));
  f.setRooms(rooms);
  const list = f.getNode('#streamerList');
  list.innerHTML = 'unchanged';
  await f.enterWatchRoom(rooms[0]);
  await f.flush();
  const selected = () => [...f.sidebarButtons.values()].map(b => b.classList.contains('is-selected'));
  assert.deepEqual(selected(), [true, false]);
  await f.enterWatchRoom(rooms[1]);
  await f.flush();
  stale(jsonResponse({ live: false, anchor: '旧请求' }));
  await f.flush();
  assert.deepEqual(selected(), [false, true]);
  assert.equal(list.innerHTML, 'unchanged');
  assert.equal(f.state.currentRoom, rooms[1]);
  assert.equal(rooms[0].live, true);
  data = { ...data, anchor: '新昵称', title: '新标题', avatar: '/sample.png' };
  await f.loadWatchRoom(rooms[1]);
  assert.match(list.innerHTML, /新昵称/);
  assert.match(list.innerHTML, /新标题/);
  assert.match(list.innerHTML, /sample.png/);
  data = { live: false };
  await f.loadWatchRoom(rooms[1]);
  assert.match(list.innerHTML, /未开播/);
  f.stopWatchRoom();
});

test('弹幕满屏跳过无效解析，保留回声去重、空位接收与跨房间隔离', () => {
  const f = createFixture();
  const overlay = f.getNode('#danmakuOverlay');
  let parsed = 0;
  const shown = [];
  overlay.childElementCount = 0;
  overlay.appendChild = node => { shown.push(node.textContent); overlay.childElementCount++; };
  const send = (source, content) => {
    const message = new Event('message');
    Object.defineProperty(message, 'data', { get() { parsed++; return JSON.stringify({ content }); } });
    source.dispatchEvent(message);
  };
  f.env.startDanmaku({ key: 'huya:1', platform: 'huya', roomId: '1' });
  f.player.overlay = true;
  const source = f.danmaku.source;
  for (let i = 0; i < 5000; i++) send(source, String(i));
  assert.equal(shown.length, 41);
  assert.equal(parsed, 41);
  f.danmaku.selfSent.push({ content: '回声', at: f.env.Date.now() });
  send(source, '回声');
  assert.equal(f.danmaku.selfSent.length, 0);
  assert.equal(shown.length, 41);
  f.danmaku.selfSent.push({ content: '过期', at: f.env.Date.now() - 11000 });
  send(source, '其他');
  assert.equal(parsed, 42);
  overlay.childElementCount--;
  send(source, '回声');
  assert.equal(shown.at(-1), '回声');
  f.env.stopDanmaku();
  f.env.startDanmaku({ key: 'huya:2', platform: 'huya', roomId: '2' });
  overlay.childElementCount = 0;
  send(source, '旧房间');
  send(f.danmaku.source, '当前房间');
  assert.deepEqual(shown.slice(-2), ['回声', '当前房间']);
  f.env.stopDanmaku();
});

test('逐帧探针按视频提交增量计数，兼容合并回调和换源归零', async () => {
  const f = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/ok.flv' }] }),
  });
  installFakeFlv(f.env);
  f.setRooms([{ platform: 'huya', roomId: '9', key: 'huya:9', live: true }]);
  f.clickCard('huya:9');
  await f.handleRoute();
  await f.flush();
  const first = f.findFirstFrameId();
  const sample = (time, count) => f.fireFrame([...f.frames.keys()].find(id => id !== first), time, time, count);
  sample(1100, 100);
  sample(1250, 105);
  assert.equal(f.player.frameStats.frames, 5);
  assert.equal(f.player.frameStats.merged, 4);
  assert.equal(f.player.frameStats.over100, 1);
  sample(1300, 1);
  assert.equal(f.player.frameStats.frames, 6);
});

test('读取偏好期间断网又恢复，不跳过弹幕与探针初始化或重复进房', async () => {
  const f = createFixture({
    onFetch: async () => jsonResponse({ live: true, streams: [{ type: 'flv', url: '/test.flv' }] }),
  });
  installFakeFlv(f.env);
  const { promise, resolve } = Promise.withResolvers();
  const fetch = f.env.fetch;
  f.env.fetch = (url, options) => url === '/api/prefs' ? promise : fetch(url, options);
  const entering = f.enterWatchRoom({ platform: 'huya', roomId: '5', key: 'huya:5' });
  await f.flush();
  f.env.handleNetworkOffline();
  f.env.handleNetworkOnline();
  resolve(jsonResponse({}));
  await entering;
  await f.flush();
  assert.ok(f.danmaku.source);
  assert.ok(f.player.frameStats);
  assert.equal(f.resolveCalls.length, 1);
  f.stopWatchRoom();
});

test('分段掉帧包括起播瞬间，合并回调单列，换源和不可用计数不伪造增量', async () => {
  const f = createFixture();
  f.state.currentRoom = { platform: 'huya', roomId: '9', key: 'huya:9' };
  const setQuality = (totalVideoFrames, droppedVideoFrames) => {
    f.video.getVideoPlaybackQuality = () => ({ totalVideoFrames, droppedVideoFrames });
  };
  const report = (ms) => {
    f.setNow(1000 + ms);
    f.env.reportEvent('test' + ms);
    return f.diagnostics.at(-1).frames;
  };
  setQuality(20, 1);
  f.startStallProbe();
  f.fireFrame([...f.frames.keys()][0], 1100, 1100, 2);
  f.fireFrame([...f.frames.keys()][0], 1200, 1200, 7);
  setQuality(30, 3);
  const first = report(250);
  assert.equal(first.mergedCallbacks, 4);
  assert.deepEqual(first.qualityWindow, { ms: 250, total: 10, dropped: 2 });
  setQuality(60, 4);
  const second = report(750);
  assert.equal(second.mergedCallbacks, 0);
  assert.deepEqual(second.qualityWindow, { ms: 500, total: 30, dropped: 1 });
  setQuality(2, 0);
  assert.equal(report(1000).qualityWindow, null);
  setQuality(14, 0);
  assert.deepEqual(report(1200).qualityWindow, { ms: 200, total: 12, dropped: 0 });
  f.video.getVideoPlaybackQuality = () => { throw new Error('unavailable'); };
  assert.equal(report(1400).qualityWindow, null);
  f.stopStallProbe();
});

test('Mac 退出全屏在窗口恢复后解除原布局，缺少 resize 时也会恢复', async () => {
  const f = createFixture();
  const { window, document } = f.env;
  Object.assign(window, { innerWidth: 1250, innerHeight: 760, livehub: { platform: 'darwin' } });
  const events = new EventTarget();
  document.addEventListener = events.addEventListener.bind(events);
  const shell = f.getNode('.hub-shell');
  const stage = f.getNode('#watchPlayer');
  stage.requestFullscreen = async () => { document.fullscreenElement = stage; };
  f.env.hijackVideoFullscreen();
  for (const resize of [true, false]) {
    window.innerWidth = 1250;
    f.env.enterFullscreen();
    window.innerWidth = 1470;
    events.dispatchEvent(new Event('fullscreenchange'));
    assert.equal(shell.style.width, '1250px');
    document.fullscreenElement = null;
    events.dispatchEvent(new Event('fullscreenchange'));
    assert.equal(shell.style.height, '760px');
    if (resize) {
      window.innerWidth = 1360;
      window.dispatchEvent(new Event('resize'));
      assert.equal(shell.style.width, '1250px');
      window.innerWidth = 1250;
      window.dispatchEvent(new Event('resize'));
    } else await f.advanceBy(900);
    assert.equal(shell.style.width, '');
    assert.equal(shell.style.height, '');
  }
});

test('播放偏好预读和首次进房共用一次请求，预读失败后仍能取回用户偏好', async () => {
  for (const fail of [false, true]) {
    const { env } = createFixture();
    let calls = 0;
    env.fetch = async url => {
      assert.equal(url, '/api/prefs');
      if (++calls === 1 && fail) throw new Error('offline');
      return Response.json({ sample: { volume: 0.2 } });
    };
    const preload = env.loadRoomPrefs({ preload: true });
    const [first, second] = await Promise.all([env.loadRoomPrefs(), env.loadRoomPrefs()]);
    assert.equal(first.sample.volume, 0.2);
    assert.equal(first, second);
    assert.equal(await preload, fail ? null : first);
    assert.equal(calls, fail ? 2 : 1);
  }
});

test('桌面抖音进房先启动本地 FLV 引擎，预读失败不阻塞取流或实际 HLS 播放', async () => {
  const calls = [];
  const f = createFixture({
    onFetch: async () => {
      calls.push('resolve');
      return jsonResponse({ live: true, streams: [{ type: 'hls', url: '/room.m3u8' }] });
    },
  });
  f.win.livehub = {};
  f.env.loadEngine = async type => {
    calls.push(type);
    if (type === 'flv') throw new Error('preload failed');
  };
  const players = installFakeHls(f.env);
  const room = { platform: 'douyin', roomId: '42', key: 'douyin:42', live: true };
  f.setRooms([room]);
  await f.enterWatchRoom(room);
  await f.flush();
  assert.deepEqual(calls, ['flv', 'resolve', 'hls']);
  assert.equal(players.length, 1);
});
