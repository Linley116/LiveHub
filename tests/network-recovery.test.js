import test from 'node:test';
import assert from 'node:assert/strict';
import { source } from './web-source.js';
import { runInNewContext } from 'node:vm';


function makeNode() {
  const target = new EventTarget();
  const classes = new Set();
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
    setAttribute() {},
    appendChild() {},
    remove() {},
  });
}

function createFixture({ online = true, onFetch, isDesktop = false } = {}) {
  let now = 10_000;
  let nextTimerId = 1;
  const timers = new Map();
  const nodes = new Map();
  const getNode = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, makeNode());
    return nodes.get(sel);
  };
  const messages = [];
  const fetches = [];
  let inFlightResolves = 0;
  let maxInFlightResolves = 0;
  const video = Object.assign(new EventTarget(), {
    paused: false,
    readyState: 4,
    currentTime: 0,
    duration: Infinity,
    volume: 1,
    muted: true,
    currentSrc: '',
    playCalls: 0,
    pause() { this.paused = true; },
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    load() {},
    removeAttribute() { this.currentSrc = ''; },
  });
  nodes.set('#watchVideo', video);

  const win = Object.assign(new EventTarget(), {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    livehub: isDesktop ? { isDesktop: true } : undefined,
  });
  const nav = { onLine: online };
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    documentElement: { dataset: {} },
    querySelector: (sel) => getNode(sel),
    querySelectorAll: () => [],
    getElementById: (id) => getNode('#' + id),
    addEventListener() {},
    removeEventListener() {},
    createElement: () => makeNode(),
    head: { append() {} },
  };
  const schedule = (interval) => (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, ms, at: now + ms, interval });
    return id;
  };
  const cancel = (id) => timers.delete(id);

  const defaultFetch = async (url) => {
    if (url === '/api/prefs') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ error: 'fetch failed' }), { status: 502, headers: { 'content-type': 'application/json' } });
  };
  const fetchImpl = async (url, options = {}) => {
    const record = { url, at: now, signal: options.signal };
    fetches.push(record);
    const isResolve = String(url).startsWith('/api/resolve');
    if (isResolve) {
      inFlightResolves++;
      maxInFlightResolves = Math.max(maxInFlightResolves, inFlightResolves);
    }
    try {
      const handler = onFetch || defaultFetch;
      return await handler(url, options, record);
    } finally {
      if (isResolve) inFlightResolves--;
    }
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
    Date: { now: () => now },
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 720,
    navigator: nav,
    window: win,
    document: doc,
    EventSource: FakeEventSource,
    location: { hash: '' },
    setTimeout: schedule(false),
    clearTimeout: cancel,
    setInterval: schedule(true),
    clearInterval: cancel,
    fetch: fetchImpl,
  };

  const exportsExpr = `({
    player, state, loadWatchRoom, enterWatchRoom, stopWatchRoom,
    playStream, reconnectLiveStream, handleFiniteStream, RECONNECT_MAX_ATTEMPTS,
  })`;
  const app = runInNewContext(source + '\n' + exportsExpr, env);
  // 包装提示函数，便于断言用户可见状态
  const origShowMessage = env.showPlayerMessage;
  env.showPlayerMessage = (text, kind) => { messages.push({ text, kind, at: now }); return origShowMessage(text, kind); };
  env.loadEngine = async () => {};
  env.bindPlaybackRecovery();

  const flush = async (turns = 6) => {
    for (let i = 0; i < turns; i++) await new Promise(r => setImmediate(r));
  };
  const advanceBy = async (ms) => {
    const target = now + ms;
    while (true) {
      const next = [...timers.values()]
        .filter(t => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      now = next.at;
      if (next.interval) next.at += next.ms;
      else timers.delete(next.id);
      next.fn();
      await flush();
    }
    now = target;
    await flush();
  };
  const resolveCalls = () => fetches.filter(f => String(f.url).startsWith('/api/resolve'));

  return {
    ...app,
    env,
    win,
    nav,
    video,
    timers,
    messages,
    resolveCalls,
    getNode,
    getMaxInFlightResolves: () => maxInFlightResolves,
    getInFlightResolves: () => inFlightResolves,
    flush,
    advanceBy,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function installFakeFlv(env) {
  const instances = [];
  env.mpegts = env.window.mpegts = {
    BaseLoader: class {},
    ErrorTypes: { NETWORK_ERROR: 'NetworkError', MEDIA_ERROR: 'MediaError', OTHER_ERROR: 'OtherError' },
    Events: { ERROR: 'error', MEDIA_INFO: 'media_info' },
    isSupported: () => true,
    createPlayer: (_source, config) => {
      const handlers = new Map();
      const inst = {
        config,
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
    constructor(config) {
      this.config = config;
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

test('虎牙解析失败后在 1.5s 自动重试，不被 2.5s 节流和 8s 冷却拦截，并保留房间和画质', async () => {
  let count = 0;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      count++;
      if (count === 1) return jsonResponse({ error: 'huya resolve failed' }, 502);
      return jsonResponse({
        live: true,
        quality: '2000',
        qualities: [{ id: '2000', name: '高清' }],
        streams: [{ type: 'flv', url: '/mock-huya.flv', name: '主线路' }],
      });
    },
  });
  installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', roomId: '123', key: 'huya:123' };
  f.player.quality = '2000';

  await f.reconnectLiveStream('初始重连');
  assert.equal(f.resolveCalls().length, 1);
  assert.match(f.resolveCalls()[0].url, /platform=huya&room=123&ratio=2000&fresh=1/);

  // 1499ms 时还未到重试时刻
  await f.advanceBy(1499);
  assert.equal(f.resolveCalls().length, 1);

  // 到 1500ms 时必须真正触发重试（修复前被 2.5s 节流和 8s 冷却吞掉）
  await f.advanceBy(1);
  assert.equal(f.resolveCalls().length, 2);
  assert.match(f.resolveCalls()[1].url, /platform=huya&room=123&ratio=2000&fresh=1/);
  assert.equal(f.player.quality, '2000');
  assert.equal(f.state.currentRoom.key, 'huya:123');

  // 真正起播后重置退避计数
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(f.player.reconnectAttempt, 0);
  assert.equal(f.player.needsReconnect, false);
  assert.equal(f.player.resolving, false);
});

test('解析返回 502 时按指数退避，404 不自动重试', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      return jsonResponse({ error: 'upstream unreachable' }, 502);
    },
  });
  f.state.currentRoom = { platform: 'bilibili', roomId: '42', key: 'bilibili:42' };
  f.player.quality = '10000';

  await f.loadWatchRoom(f.state.currentRoom, { quality: '10000' });
  const expectedDelays = [1500, 3000, 6000, 12000, 24000, 30000, 30000, 30000];
  assert.equal(f.resolveCalls().length, 1);

  for (let i = 0; i < expectedDelays.length; i++) {
    const delay = expectedDelays[i];
    await f.advanceBy(delay - 1);
    assert.equal(f.resolveCalls().length, i + 1, `第 ${i + 1} 次重试不应提前触发`);
    await f.advanceBy(1);
    assert.equal(f.resolveCalls().length, i + 2, `第 ${i + 1} 次重试应在 ${delay}ms 后触发`);
    assert.match(f.resolveCalls()[i + 1].url, /qn=10000/);
  }

  // 达到上限后停止自动重试，不再无限发请求或留下重试计时器
  await f.advanceBy(120_000);
  assert.equal(f.resolveCalls().length, 1 + f.RECONNECT_MAX_ATTEMPTS);
  assert.equal(f.player.retryTimer, null);
  assert.match(f.messages.at(-1).text, /多次重连失败/);

  // 400/404 客户端错误不自动重试
  const f404 = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      return jsonResponse({ error: '房间不存在' }, 404);
    },
  });
  f404.state.currentRoom = { platform: 'bilibili', roomId: '99', key: 'bilibili:99' };
  await f404.loadWatchRoom(f404.state.currentRoom);
  await f404.advanceBy(60_000);
  assert.equal(f404.resolveCalls().length, 1);
  assert.equal(f404.player.retryTimer, null);
});

test('抖音解析已停止重试时，保留服务端提示，断网恢复不再取流，手动重连仍可播放', async t => {
  const { PLATFORMS } = await import('../server/resolvers/index.js');
  const { startServer } = await import('../server/index.js');
  const { server, port } = await startServer({ port: 0 });
  t.after(() => server.close());
  const message = '抖音未返回房间信息，请稍后手动重连';
  t.mock.method(PLATFORMS.douyin, 'resolve', async () => {
    throw Object.assign(new Error(message), { code: 'DOUYIN_EMPTY_RESPONSE', retryable: false, detail: 'private' });
  });
  const response = await fetch(`http://127.0.0.1:${port}/api/resolve?platform=douyin&room=42`);
  assert.equal(response.status, 502);
  const failure = await response.json();
  assert.deepEqual(failure, { error: message, code: 'DOUYIN_EMPTY_RESPONSE', retryable: false, roomStatus: 'unknown' });

  let attempts = 0;
  const f = createFixture({ onFetch: async url => {
    if (url === '/api/prefs') return jsonResponse({});
    if (++attempts === 1) return jsonResponse(failure, 502);
    return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/live.flv' }] });
  } });
  installFakeFlv(f.env);
  const room = f.state.currentRoom = { platform: 'douyin', roomId: '42', key: 'douyin:42' };
  await f.loadWatchRoom(room);
  f.win.dispatchEvent(new Event('offline'));
  f.win.dispatchEvent(new Event('online'));
  await f.advanceBy(120_000);
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.getNode('#playerMessageText').textContent, message);
  assert.equal(f.player.retryTimer, null);
  await f.loadWatchRoom(room, { fresh: true });
  await f.flush();
  assert.equal(f.resolveCalls().length, 2);
  assert.ok(f.player.flv);
});

test('下播轮询遇到抖音验证提示，停止倒计时和自动重试', async () => {
  let attempts = 0;
  const f = createFixture({ onFetch: async url => {
    if (url === '/api/prefs') return jsonResponse({});
    if (++attempts === 1) return jsonResponse({ live: false });
    return jsonResponse({ error: '请完成验证', retryable: false, code: 'DOUYIN_VERIFICATION' }, 502);
  } });
  f.state.currentRoom = { platform: 'douyin', roomId: '42', key: 'douyin:42' };
  await f.loadWatchRoom(f.state.currentRoom);
  await f.advanceBy(120_000);
  assert.equal(f.resolveCalls().length, 2);
  assert.equal(f.player.hostOffline, false);
  assert.equal(f.getNode('#playerMessageText').textContent, '请完成验证');
  assert.equal(f.player.retryTimer, null);
});

test('浏览器 offline/online 事件：离线暂停重试风暴，恢复后立即保留房间与画质重连', async () => {
  let fail = false;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (fail) return jsonResponse({ error: 'offline' }, 502);
      return jsonResponse({
        live: true,
        quality: '4',
        qualities: [{ id: '4', name: '原画' }],
        streams: [{ type: 'flv', url: '/mock.flv', name: '主线' }],
      });
    },
  });
  const flvs = installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'douyu', roomId: '888', key: 'douyu:888' };
  f.player.quality = '4';
  await f.playStream({ type: 'flv', url: '/mock.flv' });
  await f.flush();

  // 正常播放时无意义的 online 不打断播放
  f.win.dispatchEvent(new Event('online'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 0);

  // 断网：离线期间 FLV 报网络错和反复调用 reconnectLiveStream 都不应发请求
  fail = true;
  f.nav.onLine = false;
  f.win.dispatchEvent(new Event('offline'));
  flvs[0].emit('error', 'NetworkError', 'NETWORK_EXCEPTION', { msg: 'net down' });
  await f.reconnectLiveStream('manual retry while offline');
  await f.advanceBy(60_000);
  assert.equal(f.resolveCalls().length, 0);
  assert.equal(f.player.retryTimer, null);
  assert.equal(f.player.needsReconnect, true);

  // 恢复联网：立刻重连且连续 online 抖动不并行堆积
  fail = false;
  f.nav.onLine = true;
  f.win.dispatchEvent(new Event('online'));
  f.win.dispatchEvent(new Event('online'));
  f.win.dispatchEvent(new Event('online'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.getMaxInFlightResolves(), 1);
  assert.match(f.resolveCalls()[0].url, /platform=douyu&room=888&rate=4&fresh=1/);
});

test('FLV 网络错误自动重连（非网络错误忽略），HLS 致命错误不被 clearing 吞掉', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      return jsonResponse({
        live: true,
        quality: '2',
        qualities: [{ id: '2', name: '高清' }],
        streams: [{ type: 'hls', url: '/mock.m3u8', name: 'HLS' }],
      });
    },
  });
  const flvs = installFakeFlv(f.env);
  const hlss = installFakeHls(f.env);
  f.state.currentRoom = { platform: 'douyin', roomId: '777', key: 'douyin:777' };
  f.player.quality = '2';

  await f.playStream({ type: 'flv', url: '/mock.flv' });
  await f.flush();

  // 非网络错误不触发自动重连
  flvs[0].emit('error', 'MediaError', 'MEDIA_SOURCE_ERROR', { msg: 'bad codec' });
  await f.flush();
  assert.equal(f.resolveCalls().length, 0);

  // FLV 网络错误触发自动重连
  flvs[0].emit('error', 'NetworkError', 'NETWORK_EXCEPTION', { msg: 'connection reset' });
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);

  // 刚返回的新 HLS 流在 player.clearing 仍为 true 时立刻报致命错误，不能被吞掉
  assert.equal(f.player.clearing, true);
  assert.equal(hlss.length, 1);
  hlss[0].emit('error', 'error', { fatal: true, type: 'networkError', details: 'manifestLoadError' });
  await f.flush();
  // 2.5s 节流窗口内会被调度而非丢弃
  assert.ok(f.player.retryTimer !== null);
  await f.advanceBy(2500);
  assert.equal(f.resolveCalls().length, 2);
});

test('解析成功但起播前持续失败时保留退避计数，到达上限后停止', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      return jsonResponse({
        live: true,
        quality: '1',
        qualities: [{ id: '1', name: '标清' }],
        streams: [{ type: 'hls', url: '/broken.m3u8', name: 'HLS' }],
      });
    },
  });
  const hlss = installFakeHls(f.env);
  f.state.currentRoom = { platform: 'douyin', roomId: '55', key: 'douyin:55' };

  await f.loadWatchRoom(f.state.currentRoom);
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);

  // 每次解析成功但没触发 playing 就立刻 fatal error
  for (let i = 0; i < f.RECONNECT_MAX_ATTEMPTS + 2; i++) {
    const hls = hlss.at(-1);
    hls.emit('error', 'error', { fatal: true, type: 'networkError', details: 'fragLoadError' });
    await f.advanceBy(35_000);
  }
  // 初次取流、首次引擎故障立即重连，之后最多 8 次定时重试。
  assert.equal(f.resolveCalls().length, 2 + f.RECONNECT_MAX_ATTEMPTS);
  assert.equal(f.player.retryTimer, null);
  assert.equal(f.getMaxInFlightResolves(), 1);
});

test('在途解析期间的多个故障事件不会并行堆积请求', async () => {
  let resolvePending;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      return new Promise((resolve) => { resolvePending = resolve; });
    },
  });
  installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', roomId: '66', key: 'huya:66' };

  const task = f.reconnectLiveStream('first');
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.getInFlightResolves(), 1);

  // 并行触发多种重连来源
  await f.reconnectLiveStream('second');
  f.win.dispatchEvent(new Event('online'));
  f.video.dispatchEvent(new Event('error'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.getMaxInFlightResolves(), 1);

  resolvePending(jsonResponse({
    live: true,
    streams: [{ type: 'flv', url: '/ok.flv' }],
  }));
  await task;
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);
});

test('退出、切台、手动暂停后不误播且不留重试计时器，旧任务不能干扰当前房间', async () => {
  let resolveRoomA;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (String(url).includes('room=A')) {
        return new Promise((resolve) => { resolveRoomA = resolve; });
      }
      return jsonResponse({ error: 'temp fail' }, 502);
    },
  });
  const flvs = installFakeFlv(f.env);

  // 1) 切台：A 房间在途解析不能干扰 B 房间
  await f.enterWatchRoom({ platform: 'huya', roomId: 'A', key: 'huya:A' });
  await f.flush();
  const roomAPromise = f.resolveCalls().length;
  assert.equal(roomAPromise, 1);
  await f.enterWatchRoom({ platform: 'douyu', roomId: 'B', key: 'douyu:B' });
  await f.flush();
  // A 房间迟到返回 live: true，不能播放或改写 B 房间
  resolveRoomA(jsonResponse({
    live: true,
    streams: [{ type: 'flv', url: '/roomA.flv' }],
  }));
  await f.flush();
  assert.equal(f.state.currentRoom.key, 'douyu:B');
  assert.equal(flvs.length, 0);

  // 2) 手动暂停：清除重试计时器，后续 online / error 不自动恢复
  f.video.paused = false;
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  assert.equal(f.player.userPaused, true);
  assert.equal(f.player.retryTimer, null);
  const callsBeforePauseEvents = f.resolveCalls().length;
  f.win.dispatchEvent(new Event('offline'));
  f.win.dispatchEvent(new Event('online'));
  f.video.dispatchEvent(new Event('error'));
  await f.advanceBy(60_000);
  assert.equal(f.resolveCalls().length, callsBeforePauseEvents);
  assert.equal(f.player.retryTimer, null);

  // 3) 退出房间：清理所有重试与后台计时器，online 不触发请求
  f.player.userPaused = false;
  f.stopWatchRoom();
  assert.equal(f.timers.size, 0);
  f.win.dispatchEvent(new Event('online'));
  await f.advanceBy(60_000);
  assert.equal(f.resolveCalls().length, callsBeforePauseEvents);
});

test('主播下播走原有 30 秒倒计时逻辑，网络波动或瞬时 502 不抢占为错误重连', async () => {
  let step = 0;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      step++;
      if (step === 1) return jsonResponse({ live: false, title: '未开播' });
      if (step === 2) return jsonResponse({ error: 'network blip' }, 502);
      return jsonResponse({
        live: true,
        streams: [{ type: 'flv', url: '/live-again.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', roomId: '101', key: 'huya:101' };

  await f.loadWatchRoom(f.state.currentRoom);
  assert.equal(f.player.hostOffline, true);
  assert.equal(f.player.retryTimer, null);
  assert.match(f.getNode('#playerMessageText').textContent, /主播当前未开播 · 30 秒后自动重试/);

  // offline -> online 不抢占下播倒计时
  f.win.dispatchEvent(new Event('offline'));
  f.win.dispatchEvent(new Event('online'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);

  // 30 秒后轮询遇到瞬时 502，仍保持下播 30 秒重试，不会退化成 1.5s 错误重试
  await f.advanceBy(30_000);
  assert.equal(f.resolveCalls().length, 2);
  assert.equal(f.player.hostOffline, true);
  assert.equal(f.player.retryTimer, null);

  // 再过 30 秒轮询成功开播，自动恢复播放
  await f.advanceBy(30_000);
  assert.equal(f.resolveCalls().length, 3);
  assert.equal(f.player.hostOffline, false);
  assert.ok(f.player.flv !== null);
});

test('短流稳定重试（900ms）不被重连节流或冷却吞掉', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      return jsonResponse({
        live: true,
        quality: '0',
        qualities: [{ id: '0', name: '原画' }],
        streams: [{ type: 'flv', url: '/short.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', roomId: '303', key: 'huya:303' };

  await f.reconnectLiveStream('初始连接');
  assert.equal(f.resolveCalls().length, 1);

  f.player.shortStreams = 4;
  f.handleFiniteStream(15);
  await f.advanceBy(899);
  assert.equal(f.resolveCalls().length, 1);
  await f.advanceBy(1);
  assert.equal(f.resolveCalls().length, 2);
});

test('手动重连替换旧计时器，新的失败仍能继续重试，重复 online 不跳过退避', async () => {
  const f = createFixture();
  const room = f.state.currentRoom = { platform: 'huya', roomId: '1', key: 'huya:1' };
  await f.loadWatchRoom(room);
  const firstTimer = f.player.retryTimer;
  await f.loadWatchRoom(room, { fresh: true });
  assert.ok(f.timers.has(f.player.retryTimer));
  assert.ok(!f.timers.has(firstTimer));
  await f.advanceBy(1500);
  assert.equal(f.resolveCalls().length, 3);
  f.win.dispatchEvent(new Event('offline'));
  f.win.dispatchEvent(new Event('online'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 4);
  f.win.dispatchEvent(new Event('online'));
  await f.advanceBy(1499);
  assert.equal(f.resolveCalls().length, 4);
  await f.advanceBy(1);
  assert.equal(f.resolveCalls().length, 5);
});

test('斗鱼备用线路仍在请求时，主线路网络故障也能重连', async () => {
  let extraSignal;
  const f = createFixture({
    onFetch: async (url, { signal }) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url.includes('lines=extra')) {
        extraSignal = signal;
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(jsonResponse({}))));
      }
      return jsonResponse({
        live: true, hasAlternates: !url.includes('fresh=1'),
        streams: [{ type: 'flv', url: '/primary.flv' }],
      });
    },
  });
  const flvs = installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'douyu', roomId: '2', key: 'douyu:2' };
  const pending = f.loadWatchRoom(f.state.currentRoom);
  await f.flush();
  flvs[0].emit('error', 'NetworkError');
  await f.flush();
  assert.ok(extraSignal.aborted);
  await pending;
  assert.equal(flvs.length, 2);
  assert.match(f.resolveCalls().at(-1).url, /fresh=1/);
});

test('断网时进房等待联网，暂停期间不误播，点击继续才重新取流', async () => {
  const f = createFixture({
    online: false,
    onFetch: async url => url === '/api/prefs' ? jsonResponse({}) :
      jsonResponse({ live: true, streams: [{ type: 'flv', url: '/online.flv' }] }),
  });
  installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', roomId: '3', key: 'huya:3' };
  await f.loadWatchRoom(f.state.currentRoom);
  assert.equal(f.resolveCalls().length, 0);
  f.nav.onLine = true;
  f.win.dispatchEvent(new Event('online'));
  await f.flush();
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(f.resolveCalls().length, 1);
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  f.win.dispatchEvent(new Event('offline'));
  f.win.dispatchEvent(new Event('online'));
  await f.advanceBy(60_000);
  assert.ok(f.video.paused);
  assert.equal(f.resolveCalls().length, 1);
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 2);
});

test('切换画质时 fetch 失败，自动重试使用刚选的画质', async () => {
  const f = createFixture({ onFetch: async url => {
    if (url === '/api/prefs') return jsonResponse({});
    throw new TypeError('Failed to fetch');
  } });
  f.state.currentRoom = { platform: 'bilibili', roomId: '4', key: 'bilibili:4' };
  f.player.quality = '150';
  await f.loadWatchRoom(f.state.currentRoom, { quality: '400' });
  await f.advanceBy(1500);
  assert.match(f.resolveCalls()[1].url, /qn=400&fresh=1/);
});

test('反复断开和恢复会合并重连，取消的定时器不消耗重试次数', async () => {
  const f = createFixture();
  f.state.currentRoom = { platform: 'huya', roomId: '5', key: 'huya:5' };
  for (let i = 0; i < 15; i++) {
    f.win.dispatchEvent(new Event('offline'));
    f.win.dispatchEvent(new Event('online'));
    await f.advanceBy(100);
  }
  assert.equal(f.resolveCalls().length, 1);
  await f.advanceBy(999);
  assert.equal(f.resolveCalls().length, 1);
  await f.advanceBy(1);
  assert.equal(f.resolveCalls().length, 2);
  assert.equal(f.player.reconnectAttempt, 1);
});

test('解析中断网会取消请求，迟到的结果不覆盖恢复后的播放', async () => {
  let finish;
  const f = createFixture({ onFetch: async url => {
    if (url === '/api/prefs') return jsonResponse({});
    if (!url.includes('fresh=1')) return new Promise(resolve => { finish = resolve; });
    return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/recovered.flv' }] });
  } });
  const flvs = installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', roomId: '6', key: 'huya:6' };
  const pending = f.loadWatchRoom(f.state.currentRoom);
  await f.flush();
  f.win.dispatchEvent(new Event('offline'));
  assert.ok(f.resolveCalls()[0].signal.aborted);
  f.win.dispatchEvent(new Event('online'));
  await f.flush();
  finish(jsonResponse({ live: false }));
  await pending;
  assert.equal(f.player.hostOffline, false);
  assert.equal(flvs.length, 1);
  assert.equal(f.player.flv, flvs[0]);
});

test('抖音恢复联网时只通知当前房间一次，不取消用户暂停或重开受限窗口', () => {
  const f = createFixture({ isDesktop: true });
  const recovered = [];
  f.win.livehub.danmaku = {
    open: async () => {}, close: async () => {},
    recover: async id => { recovered.push(id); },
  };
  const room = { key: 'douyin:1', roomId: '1', platform: 'douyin' };
  f.state.currentRoom = room;
  f.env.startDanmaku(room);
  f.getNode('#watchPage').hidden = false;
  f.player.userPaused = true;
  f.env.handleNetworkOffline();
  f.env.handleNetworkOnline();
  f.env.handleNetworkOnline();
  assert.deepEqual(recovered, ['1']);
  assert.equal(f.player.userPaused, true);
  assert.equal(f.resolveCalls().length, 0);
  f.player.phase = 'manual';
  f.env.handleNetworkOffline();
  f.env.handleNetworkOnline();
  f.env.stopDanmaku();
  f.player.phase = 'network';
  f.env.handleNetworkOffline();
  f.env.handleNetworkOnline();
  assert.deepEqual(recovered, ['1']);
});

test('旧重试回调迟到不能清空下一轮计时器，离开后没有遗留任务', async () => {
  const f = createFixture();
  const room = f.state.currentRoom = { platform: 'huya', key: 'huya:1', roomId: '1' };
  await f.loadWatchRoom(room);
  const old = f.timers.get(f.player.retryTimer).fn;
  await f.loadWatchRoom(room, { fresh: true });
  const current = f.player.retryTimer;
  assert.ok(current);
  old();
  assert.equal(f.player.retryTimer, current);
  f.stopWatchRoom();
  assert.equal(f.timers.has(current), false);
});

test('开播检查强制更新，旧倒计时不能抢占同房间的新倒计时', async () => {
  const f = createFixture({ onFetch: async () => jsonResponse({ live: false }) });
  const room = f.state.currentRoom = { platform: 'douyin', key: 'douyin:1', roomId: '1' };
  await f.loadWatchRoom(room);
  await f.advanceBy(29_000);
  const old = [...f.timers.values()].find(t => t.interval && t.ms === 1000).fn;
  await f.loadWatchRoom(room, { fresh: true });
  old();
  await f.flush();
  assert.equal(f.resolveCalls().length, 2);
  await f.advanceBy(30_000);
  assert.equal(f.resolveCalls().length, 3);
  assert.match(f.resolveCalls()[2].url, /fresh=1/);
  f.stopWatchRoom();
});

test('切台后旧房间不能重新发起解析，暂停时切换本地线路不启动引擎', async () => {
  const f = createFixture();
  const flv = installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'huya', key: 'huya:1', roomId: '1' };
  await f.loadWatchRoom({ platform: 'huya', key: 'huya:2', roomId: '2' });
  assert.equal(f.resolveCalls().length, 0);
  f.player.userPaused = true;
  await f.playStream({ type: 'flv', url: '/test' });
  assert.equal(flv.length, 0);
  assert.equal(f.player.needsReconnect, true);
});

test('手动处理状态阻止引擎的迟到重连和旧线路播放', async () => {
  const f = createFixture({ onFetch: async () => jsonResponse({ error: '停止', retryable: false }, 502) });
  const room = f.state.currentRoom = { platform: 'douyin', key: 'douyin:1', roomId: '1' };
  const flv = installFakeFlv(f.env);
  await f.loadWatchRoom(room);
  await f.reconnectLiveStream('迟到');
  await f.playStream({ type: 'flv', url: '/test' });
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(flv.length, 0);
});

test('暂停期间不累计低缓冲时长，恢复后仍允许持续低缓冲降档', async () => {
  const f = createFixture();
  f.state.currentRoom = { platform: 'huya' };
  f.video.buffered = { length: 1, start: () => 0, end: () => 0.6 };
  let changes = 0;
  f.env.degradeQuality = () => { changes++; };
  f.env.tunePlaybackRate();
  await f.advanceBy(2000);
  f.video.pause();
  f.env.tunePlaybackRate();
  await f.advanceBy(10000);
  await f.video.play();
  f.env.tunePlaybackRate();
  assert.equal(changes, 0);
  await f.advanceBy(8001);
  f.env.tunePlaybackRate();
  assert.equal(changes, 1);
});

test('低缓冲只计算播放位置所在区间，切换引擎后重新计时', () => {
  const f = createFixture();
  f.state.currentRoom = { platform: 'huya' };
  f.video.buffered = { length: 2, start: i => [0, 5][i], end: i => [0.6, 10][i] };
  f.env.tunePlaybackRate();
  assert.ok(f.player.lowBufferSince > 0);
  f.env.clearPlayerEngine();
  assert.equal(f.player.lowBufferSince, 0);
});

test('点击暂停、离线和缓冲区断点立即结束当前低缓冲计时', () => {
  const f = createFixture();
  f.state.currentRoom = { platform: 'huya' };
  f.video.buffered = { length: 1, start: () => 0, end: () => 0.5 };
  f.env.tunePlaybackRate();
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  assert.equal(f.player.lowBufferSince, 0);
  f.player.userPaused = false;
  f.video.paused = false;
  f.env.tunePlaybackRate();
  assert.ok(f.player.lowBufferSince);
  f.video.currentTime = 0.6;
  f.env.tunePlaybackRate();
  assert.equal(f.player.lowBufferSince, 0);
  f.video.currentTime = 0;
  f.env.tunePlaybackRate();
  f.win.dispatchEvent(new Event('offline'));
  assert.equal(f.player.lowBufferSince, 0);
});

function lagFixture(base = 5) {
  const f = createFixture();
  const { env, video, state, player } = f;
  state.currentRoom = { key: 'test', platform: 'douyu' };
  player.flv = {};
  env.armStallMonitor(video, new AbortController().signal);
  env.reportEvent = () => {};
  Object.assign(video, {
    currentTime: 10, playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => video.currentTime + f.depth },
  });
  f.depth = base;
  for (let i = 0; i < 5; i++) env.tunePlaybackRate();
  f.wait = async ms => {
    env.onPlaybackStarved();
    await f.advanceBy(ms);
    env.onPlaybackRecovered();
  };
  f.play = async seconds => {
    for (let i = 0; i < seconds; i++) {
      await f.advanceBy(1000);
      video.currentTime++;
      env.tunePlaybackRate();
    }
  };
  return f;
}

test('真实等数据后只追新增延迟，保留原缓冲，seek 不导致重追或降档', async () => {
  const f = lagFixture();
  await f.wait(4000);
  f.depth = 8;
  await f.play(14);
  assert.equal(f.video.currentTime, 24);
  await f.play(1);
  assert.equal(f.video.currentTime, 28);
  f.env.onPlaybackStarved();
  assert.equal(f.player.starveMarks.length, 1);
  f.env.onPlaybackRecovered();
  await f.play(16);
  assert.equal(f.video.currentTime, 44);
});

test('短卡后即使缓冲暴涨也只追实际损失，二次等待重置稳定期', async () => {
  const f = lagFixture(2);
  await f.wait(2000);
  f.depth = 12;
  await f.play(12);
  await f.wait(1000);
  await f.play(14);
  assert.equal(f.video.currentTime, 36);
  await f.play(1);
  assert.equal(f.video.currentTime, 40);
});

test('弱网继续消耗缓冲时不追，恢复后保留至少四秒', async () => {
  const f = lagFixture(2);
  await f.wait(6000);
  f.depth = 8;
  await f.play(14);
  f.depth = 6;
  await f.play(1);
  assert.equal(f.video.currentTime, 25);
  await f.play(3);
  assert.equal(f.video.currentTime, 30);
});

test('暂停、后台、手动切换、跨段缓冲、HLS 和离线不触发恢复跳转', async () => {
  for (const change of [
    f => { f.player.userPaused = true; },
    f => { f.env.document.hidden = true; f.env.handlePlaybackVisibility(); f.env.document.hidden = false; },
    f => { f.video.seeking = true; },
    f => { f.video.playbackRate = 1.5; },
    f => { f.player.playSeq++; },
    f => { f.player.stallState.triggered = true; },
    f => { f.player.retryTimer = 1; },
    f => { f.env.checkPlaybackStall(f.video, 90000); },
    f => { f.video.buffered = { length: 2, start: i => i ? 99 : 0, end: i => i ? 120 : 48 }; },
    f => { f.player.hls = {}; },
    f => { f.nav.onLine = false; },
  ]) {
    const f = lagFixture();
    await f.wait(4000);
    f.depth = 10;
    change(f);
    await f.play(17);
    assert.equal(f.video.currentTime, 27);
  }
});

for (const platform of ['huya', 'bilibili', 'douyin']) {
  test(`${platform} 桌面 FLV 静音起播等可播后对齐一次刷新，超时或切台不重复播放`, async () => {
    for (const mode of ['frame', 'timeout', 'abort', 'no-canplay']) {
      const f = createFixture({ isDesktop: true });
      const { video, state, env } = f;
      state.currentRoom = { platform };
      const ctrl = new AbortController();
      let callback, starts = 0;
      env.requestAnimationFrame = fn => { callback = fn; return 1; };
      env.cancelAnimationFrame = () => {};
      Object.assign(video, { autoplay: true, paused: true, readyState: 0 });
      const info = env.alignDesktopFlvStart(video, ctrl.signal, () => starts++);
      assert.equal(video.autoplay, false);
      info();
      if (mode !== 'no-canplay') {
        video.readyState = 3;
        video.dispatchEvent(new Event('canplay'));
        info();
      }
      assert.equal(starts, 0);
      if (mode === 'abort') ctrl.abort();
      if (mode === 'frame') {
        callback();
        assert.equal(starts, 1);
      } else {
        await f.advanceBy(mode === 'no-canplay' ? 500 : 50);
        assert.equal(starts, mode === 'abort' ? 0 : 1);
      }
      callback?.();
      video.dispatchEvent(new Event('canplay'));
      await f.advanceBy(1000);
      assert.equal(starts, mode === 'abort' ? 0 : 1);
      ctrl.abort();
      assert.equal(video.autoplay, true);
    }
  });

  test(`${platform} 非桌面、其他平台、有声或后台起播沿用原路径`, () => {
    for (const mode of ['web', 'other', 'sound', 'hidden']) {
      const f = createFixture({ isDesktop: mode !== 'web' });
      f.state.currentRoom = { platform: mode === 'other' ? 'douyu' : platform };
      f.video.muted = mode !== 'sound';
      f.env.document.hidden = mode === 'hidden';
      f.env.cancelAnimationFrame = () => {};
      const ready = () => {};
      assert.equal(f.env.alignDesktopFlvStart(f.video, new AbortController().signal, ready), ready);
    }
  });
}

test('虎牙等首个刷新期间用户暂停或离开，不被迟到的媒体事件拉起', async () => {
  for (const leave of [false, true]) {
    const f = createFixture({ isDesktop: true });
    const engines = installFakeFlv(f.env);
    let callback;
    f.env.requestAnimationFrame = fn => { callback = fn; return 1; };
    f.env.cancelAnimationFrame = () => {};
    f.state.currentRoom = { key: 'huya:1', platform: 'huya' };
    f.video.autoplay = true;
    await f.playStream({ type: 'flv', url: '/sample.flv' });
    engines[0].emit('media_info');
    assert.equal(f.video.autoplay, false);
    assert.equal(f.video.playCalls, 0);
    if (leave) f.stopWatchRoom();
    else f.player.userPaused = true;
    callback();
    engines[0].emit('media_info');
    await f.advanceBy(550);
    assert.equal(f.video.playCalls, 0);
    if (!leave) f.stopWatchRoom();
    assert.equal(f.video.autoplay, true);
  }
});

test('手动暂停同步状态与侧栏，恢复要等实际播放，拆流与晚到的 playing 不覆盖断网状态', () => {
  const f = createFixture();
  f.env.bindPlaybackIndicators();
  f.state.currentRoom = { key: 'huya:1', platform: 'huya' };
  const state = () => f.getNode('#watchLiveState').textContent;
  const active = () => f.getNode('#roster').classList.contains('playing');
  const toggle = () => f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(active(), true);
  toggle();
  f.video.dispatchEvent(new Event('pause'));
  assert.equal(state(), '已暂停');
  assert.equal(f.getNode('#playerStatus').textContent, '已暂停');
  assert.equal(active(), false);
  toggle();
  f.video.dispatchEvent(new Event('play'));
  assert.equal(active(), false);
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(state(), '正在直播');
  assert.equal(active(), true);
  f.player.networkOffline = true;
  f.getNode('#watchLiveState').textContent = '网络断开';
  f.video.dispatchEvent(new Event('pause'));
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(state(), '网络断开');
  assert.equal(active(), false);
});

test('智能铺满仅裁切不超过 8%，竖屏、未知尺寸和手动选择独立处理', () => {
  const { shouldFill } = createFixture().env;
  assert.equal(shouldFill('auto', 1, 0.92), true);
  assert.equal(shouldFill('auto', 0.91, 1), false);
  assert.equal(shouldFill('auto', 9 / 16, 16 / 9), false);
  assert.equal(shouldFill('auto', NaN, 16 / 9), false);
  assert.equal(shouldFill('cover', 9 / 16, 16 / 9), true);
  assert.equal(shouldFill('contain', 16 / 9, 16 / 9), false);
});

test('代理中断没有 online 事件，播放中也修复侧栏和目录，健康视频不被打断', async () => {
  let refreshes = 0;
  const rooms = ['huya','bilibili','douyin','douyu'].map((platform,i) =>
    ({ platform, key: platform + ':1', roomId: '1', status: i % 2 ? 'offline' : 'live', live: !(i % 2) }));
  const f = createFixture({ onFetch: async (url, options) => {
    assert.equal(url, '/api/rooms/refresh');
    assert.ok(JSON.parse(options.body).recovery);
    refreshes++;
    return jsonResponse({ rooms });
  } });
  let sidebar = 0;
  f.env.renderSidebar = () => sidebar++;
  f.state.rooms = rooms.map(r => ({ ...r, status: 'unknown', failure: 'connection' }));
  f.state.currentRoom = f.state.rooms[0];
  f.player.phase = 'playing';
  f.env.refreshDueRooms();
  f.env.refreshDueRooms();
  await f.advanceBy(3501);
  assert.equal(refreshes, 1);
  assert.equal(sidebar, 1);
  assert.deepEqual(Array.from(f.state.rooms, r => r.status), ['live','offline','live','offline']);
  await f.advanceBy(60000);
  assert.equal(refreshes, 1);
  assert.equal(f.resolveCalls().length, 0);
});

test('已确认网络恢复时提前取流，同房间只唤醒一次，暂停和手动验证除外', async () => {
  for (const phase of ['retry', 'manual', 'paused', 'exhausted']) {
    const room = { key: 'huya:1', platform: 'huya', roomId: '1', failure: 'dns', status: 'unknown' };
    const f = createFixture({ onFetch: async url => {
      if (url === '/api/rooms/refresh') return jsonResponse({ rooms: [{ ...room, status: 'live', failure: null }] });
      if (url === '/api/prefs') return jsonResponse({});
      return jsonResponse({ live: false });
    } });
    f.env.renderSidebar = () => {};
    f.state.rooms = [room];
    f.state.currentRoom = room;
    f.player.phase = phase === 'paused' ? 'retry' : phase;
    f.player.userPaused = phase === 'paused';
    f.env.scheduleCatalogRecovery(true);
    await f.advanceBy(50);
    assert.equal(f.resolveCalls().length, ['retry','exhausted'].includes(phase) ? 1 : 0, phase);
  }
});

test('长时间观看时两次分散短停顿造成持续积压，稳定后只追回实际损失', async () => {
  const f = lagFixture();
  await f.wait(1000);
  f.depth = 6;
  await f.play(82);
  assert.equal(f.video.currentTime, 92);
  await f.wait(1000);
  f.depth = 7;
  await f.play(15);
  assert.equal(f.video.currentTime, 109);
  f.depth = 5;
  await f.play(20);
  assert.equal(f.video.currentTime, 129);
});

test('第一次短停顿后多余缓冲已耗尽，后一次不补追之前的时间', async () => {
  const f = lagFixture();
  await f.wait(1000);
  f.depth = 6;
  await f.play(70);
  f.depth = 5;
  await f.play(12);
  await f.wait(1000);
  f.depth = 7;
  await f.play(15);
  assert.equal(f.video.currentTime, 107);
});

test('暂停、切台、隐藏、时钟断层和过期都会清除短等待，HLS 不参与', async () => {
  for (const interrupt of [
    f => { f.player.userPaused = true; f.env.tunePlaybackRate(); f.player.userPaused = false; },
    f => { f.player.playSeq++; },
    f => { f.env.document.hidden = true; f.env.handlePlaybackVisibility(); f.env.document.hidden = false; },
    f => { f.env.checkPlaybackStall(f.video, 90000); },
    f => { f.player.hls = {}; f.env.tunePlaybackRate(); f.player.hls = null; },
    f => f.advanceBy(300001),
  ]) {
    const f = lagFixture();
    await f.wait(1000);
    f.depth = 6;
    await f.play(20);
    assert.equal(f.player.stallState.partialWait.seconds, 1);
    await interrupt(f);
    await f.play(16);
    assert.equal(f.player.stallState.partialWait, null);
    await f.wait(1000);
    f.depth = 7;
    await f.play(18);
    assert.equal(f.video.currentTime, 64);
  }
});

test('长时稳定播放的自然预载波动不触发追帧', async () => {
  const f = lagFixture();
  for (let i = 0; i < 7200; i++) {
    f.depth = 6 + 2 * Math.sin(i / 8);
    await f.play(1);
  }
  assert.equal(f.video.currentTime, 7210);
  assert.equal(f.player.stallState.depths.length, 15);
});

test('斗鱼短停顿恢复时恰逢缓冲低谷，后续连续余量仍能佐证实际损失', async () => {
  const f = lagFixture(3.6);
  await f.wait(1026);
  f.depth = 4.47;
  await f.play(20);
  f.depth = 4.72;
  await f.play(62);
  await f.wait(970);
  f.depth = 5.68;
  await f.play(15);
  // 真实损失约 2 秒，四秒保护线只允许前移 1.68 秒。
  assert.ok(Math.abs(f.video.currentTime - 108.68) < 0.001);
});

test('休眠漏掉 online 后自动恢复同房播放，重复唤醒不重复取流', async () => {
  const f = createFixture({ isDesktop: true, onFetch: async url => url === '/api/prefs' ? jsonResponse({}) :
    jsonResponse({ live: true, streams: [{ type: 'flv', url: '/resume.flv' }] }) });
  installFakeFlv(f.env);
  f.state.currentRoom = { platform: 'douyu', roomId: '1', key: 'douyu:1' };
  f.nav.onLine = false;
  f.env.handleNetworkOffline();
  f.env.handleSystemResume();
  assert.equal(f.resolveCalls().length, 0);
  f.nav.onLine = true;
  f.env.handleSystemResume();
  f.env.handleSystemResume();
  await f.advanceBy(5000);
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.player.networkOffline, false);
});

test('播放中唤醒补查过期侧栏，最小化时推迟，健康视频和用户暂停不受影响', async () => {
  for (const paused of [true, false]) {
    const room = { key: 'huya:1', platform: 'huya', roomId: '1', status: 'live', lastChecked: -90000 };
    const f = createFixture({ onFetch: async () => jsonResponse({ rooms: [{ ...room, status: 'offline', lastChecked: 10000 }] }) });
    f.state.rooms = [room];
    f.state.currentRoom = { ...room, key: 'huya:2', roomId: '2' };
    f.player.phase = 'playing';
    f.player.userPaused = paused;
    f.env.renderSidebar = () => {};
    f.env.document.hidden = true;
    f.env.handleSystemResume();
    await f.advanceBy(100);
    assert.equal(f.state.rooms[0].status, 'live');
    f.env.document.hidden = false;
    f.env.handlePlaybackVisibility();
    await f.advanceBy(100);
    assert.equal(f.state.rooms[0].status, 'offline');
    assert.equal(f.player.userPaused, paused);
    assert.equal(f.resolveCalls().length, 0);
  }
});

test('唤醒不重载正在取流的抖音页面，聚焦补收联网事件也不抢播', async () => {
  const f = createFixture({ isDesktop: true });
  let reloads = 0;
  f.win.livehub.danmaku = {
    open: async () => {}, close: async () => {}, recover: async () => { reloads++; },
  };
  const room = f.state.currentRoom = { key: 'douyin:1', roomId: '1', platform: 'douyin' };
  f.env.startDanmaku(room);
  f.player.phase = 'resolving';
  f.env.handleSystemResume();
  assert.equal(reloads, 0);
  f.player.userPaused = true;
  f.env.handleNetworkOffline();
  f.win.dispatchEvent(new Event('focus'));
  f.win.dispatchEvent(new Event('focus'));
  assert.equal(f.player.networkOffline, false);
  assert.equal(reloads, 1);
  assert.equal(f.resolveCalls().length, 0);
});

test('断网启动未收到 offline 事件，首次联网立即更新过期首页和侧栏', async () => {
  const room = { key: 'huya:1', platform: 'huya', roomId: '1', status: 'offline', lastChecked: -90000 };
  let requests = 0;
  const f = createFixture({ online: false, onFetch: async () => {
    requests++;
    return jsonResponse({ rooms: [{ ...room, status: 'live', live: true, lastChecked: 10000 }] });
  } });
  let cards = 0, sidebar = 0;
  f.env.renderRooms = () => cards++;
  f.env.renderSidebar = () => sidebar++;
  f.state.rooms = [room];
  f.env.refreshDueRooms();
  assert.equal(requests, 0);
  f.nav.onLine = true;
  f.win.dispatchEvent(new Event('online'));
  f.win.dispatchEvent(new Event('online'));
  await f.advanceBy(100);
  assert.deepEqual([requests, cards, sidebar], [1, 1, 1]);
});

async function douyinLines(prefs = {}, types = ['flv', 'hls']) {
  const room = { key: 'douyin:7', platform: 'douyin', roomId: '7' };
  const streams = types.map(type => ({ type, quality: 'HD', name: type, url: '/' + type }));
  streams.push({ type: 'hls', quality: 'SD', name: 'SD', url: '/sd' });
  const f = createFixture({ onFetch: async url => url === '/api/prefs'
    ? jsonResponse({ [room.key]: prefs })
    : jsonResponse({ live: true, qualityMode: 'local', quality: 'HD', qualities: [{ id: 'HD' }, { id: 'SD' }], streams }) });
  const flvs = installFakeFlv(f.env);
  const hlss = installFakeHls(f.env);
  f.state.currentRoom = room;
  await f.loadWatchRoom(room);
  await f.flush();
  return { ...f, flvs, hlss };
}

test('抖音 FLV 清理已播历史，不开启低延迟追帧', async () => {
  const { flvs } = await douyinLines();
  const config = flvs[0].config;
  assert.equal(config.autoCleanupSourceBuffer, true);
  assert.equal(config.autoCleanupMaxBackwardDuration, 45);
  assert.equal(config.autoCleanupMinBackwardDuration, 30);
  assert.equal(config.liveBufferLatencyChasing, false);
});

test('抖音旧序号进入自动模式，同档 FLV 优先且不依赖列表顺序', async () => {
  for (const types of [['flv', 'hls'], ['hls', 'flv']]) {
    const f = await douyinLines({ line: types.indexOf('hls') }, types);
    assert.equal(f.flvs.length, 1);
    assert.equal(f.hlss.length, 0);
    assert.match(f.getNode('#lineOptions').innerHTML, /自动 · FLV/);
  }
});

test('抖音自动起播 FLV 失败只切一次同档 HLS，不重新解析或覆盖偏好', async () => {
  const f = await douyinLines();
  f.flvs[0].emit('error', 'NetworkError');
  await f.flush();
  assert.ok(f.flvs[0].destroyed);
  assert.equal(f.hlss.length, 1);
  assert.equal(f.player.line, 1);
  assert.equal(f.hlss[0].config.progressive, true);
  assert.match(f.getNode('#lineOptions').innerHTML, /自动 · HLS/);
  f.flvs[0].emit('error', 'NetworkError');
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.hlss.length, 1);
  await f.loadWatchRoom(f.state.currentRoom);
  await f.flush();
  assert.equal(f.flvs.length, 2);
});

test('抖音手选协议按名称恢复，换档不串线，只有 HLS 时直接播放', async () => {
  const f = await douyinLines({ douyinProtocol: 'hls' });
  assert.ok(f.player.hls);
  await f.env.changeQuality('SD');
  await f.flush();
  assert.equal(f.player.line, 0);
  await f.env.changeQuality('HD');
  await f.flush();
  assert.equal(f.player.line, 1);
  assert.ok(f.player.hls);
  assert.ok((await douyinLines({}, ['hls'])).player.hls);
  const manual = await douyinLines({ douyinProtocol: 'flv' });
  manual.flvs[0].emit('error', 'NetworkError');
  await manual.flush();
  assert.equal(manual.hlss.length, 0);
});

test('抖音自动回退不跨画质，不打断暂停、离线或已稳定的播放', async () => {
  for (const mode of ['noBackup', 'paused', 'offline', 'playing']) {
    const f = await douyinLines({}, mode === 'noBackup' ? ['flv'] : undefined);
    if (mode === 'paused') f.player.userPaused = true;
    if (mode === 'offline') f.nav.onLine = false;
    if (mode === 'playing') f.player.phase = 'playing';
    f.flvs[0].emit('error', 'NetworkError');
    await f.flush();
    assert.equal(f.hlss.length, 0, mode);
  }
});

test('抖音 FLV 未出首帧且看门狗超时，尝试已解析的 HLS', async () => {
  const f = await douyinLines();
  const st = f.player.stallState;
  f.env.triggerStallRecovery(st, '未出画');
  await f.flush();
  assert.ok(st.signal.aborted);
  assert.equal(f.hlss.length, 1);
  assert.equal(f.resolveCalls().length, 1);
  f.env.triggerStallRecovery(st, '旧事件');
  assert.equal(f.hlss.length, 1);
});

test('抖音 FLV 薄缓冲稳定推进不降档，真实反复等待仍允许降档', async () => {
  const f = lagFixture(0.9);
  f.state.currentRoom.platform = 'douyin';
  let changes = 0;
  f.env.degradeQuality = () => { changes++; };
  await f.play(15);
  assert.equal(changes, 0);
  await f.wait(200);
  assert.equal(f.player.starveMarks.length, 1);
  await f.play(4);
  await f.wait(200);
  await f.play(4);
  await f.wait(200);
  assert.equal(changes, 1);
  f.env.clearPlayerEngine();
  assert.equal(f.player.starveMarks.length, 0);
});

test('B 站同档重连保留可用协议，再次失败允许回退且限定 FLV 历史缓冲', async () => {
  const hls = { type: 'hls', qn: 10000, lineIndex: 1, url: '/a' };
  const flv = { type: 'flv', qn: 10000, lineIndex: 0, url: '/b' };
  const f = createFixture({ onFetch: async url => url === '/api/prefs' ? jsonResponse({}) :
    jsonResponse({ live: true, quality: '10000', streams: [flv, hls] }) });
  const engines = installFakeFlv(f.env);
  installFakeHls(f.env);
  const room = f.state.currentRoom = { key: 'bilibili:1', roomId: '1', platform: 'bilibili' };
  f.player.streams = [hls];
  await f.loadWatchRoom(room, { isReconnect: true });
  await f.flush();
  assert.ok(f.player.hls);
  assert.equal(f.player.line, 1);
  f.player.reconnectAttempt = 1;
  await f.loadWatchRoom(room, { isReconnect: true });
  await f.flush();
  assert.ok(f.player.flv);
  assert.equal(engines[0].config.autoCleanupMaxBackwardDuration, 45);
  assert.equal(engines[0].config.autoCleanupMinBackwardDuration, 30);
});

test('斗鱼过期提示不污染开播状态，重新登录后原房恢复', async () => {
  let expired = true;
  const f = createFixture({ onFetch: async url => url === '/api/prefs' ? jsonResponse({}) :
    expired ? jsonResponse({ code: 'DOUYU_LOGIN_EXPIRED', error: '斗鱼登录已过期',
      retryable: false, roomStatus: 'unknown' }, 502) :
      jsonResponse({ live: true, streams: [{ type: 'flv', url: '/live' }] }) });
  installFakeFlv(f.env);
  const room = f.state.currentRoom = { platform: 'douyu', roomId: '8', key: 'douyu:8', status: 'live' };
  f.state.rooms = [room];
  await f.loadWatchRoom(room);
  await f.advanceBy(100000);
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.player.phase, 'manual');
  assert.equal(room.status, 'live');
  f.state.accounts = [{ platform: 'douyu', name: '斗鱼', loggedIn: true }];
  f.env.renderAccountList();
  assert.match(f.getNode('#accountList').innerHTML, /登录已过期/);
  assert.match(f.getNode('#accountList').innerHTML, /data-relogin/);
  expired = false;
  f.env.startDanmaku = f.env.stopDanmaku = f.env.loadAccounts = () => {};
  await f.env.accountChanged('douyu');
  await f.flush();
  assert.equal(f.resolveCalls().length, 2);
  assert.ok(f.player.flv);
});

test('B 站 HLS 一次卡顿内重复等待不触发连续降档', async () => {
  const f = createFixture();
  f.state.currentRoom = { platform: 'bilibili' };
  f.player.hls = {};
  f.video.currentTime = 10;
  f.env.reportEvent = () => {};
  let changes = 0;
  f.env.degradeQuality = () => { changes++; };
  for (const delay of [0, 300, 900, 3000]) {
    await f.advanceBy(delay);
    f.env.onPlaybackStarved();
  }
  assert.equal(changes, 0);
  await f.advanceBy(4000);
  f.env.onPlaybackStarved();
  assert.equal(changes, 1);
});

test('B 站原协议失效时能回退，同档偏好仍优先于自动选择', async () => {
  for (const saved of [true, false]) {
    const room = { key: 'bilibili:1', platform: 'bilibili', roomId: '1' };
    const hls = { type: 'hls', qn: 10000, lineIndex: 1, url: '/a' };
    const flv = { type: 'flv', qn: 10000, lineIndex: 0, url: '/b' };
    const f = createFixture({ onFetch: async url => url === '/api/prefs'
      ? jsonResponse(saved ? { [room.key]: { line: 0 } } : {})
      : jsonResponse({ live: true, quality: '10000', streams: [flv, { ...hls, unavailable: !saved }] }) });
    installFakeFlv(f.env);
    installFakeHls(f.env);
    f.state.currentRoom = room;
    f.player.streams = [hls];
    await f.loadWatchRoom(room, { isReconnect: true });
    await f.flush();
    assert.ok(f.player.flv);
    assert.equal(f.player.line, 0);
  }
});

test('抖音降档冷却结束时不得继承冷却期的低缓冲计时', async () => {
  const f = lagFixture(0.8);
  f.state.currentRoom.platform = 'douyin';
  let changes = 0;
  f.env.degradeQuality = () => { changes++; };
  await f.wait(100);
  f.player.degrading = true;
  await f.play(18);
  f.player.degrading = false;
  await f.play(2);
  assert.equal(changes, 0);
  await f.play(9);
  assert.equal(changes, 1);
});

test('B 站自动 HLS 连续断续先换同画质 FLV，保留手选线路，不误用低档', async () => {
  for (const mode of ['auto', 'manual', 'unavailable', 'lower']) {
    const room = { key: 'bilibili:2', platform: 'bilibili', roomId: '2' };
    const streams = [
      { type: 'hls', qn: 10000, lineIndex: 0, url: '/live.m3u8' },
      { type: 'flv', qn: mode === 'lower' ? 400 : 10000, lineIndex: 1,
        unavailable: mode === 'unavailable', url: '/live.flv' },
    ];
    const f = createFixture({ onFetch: async url => url === '/api/prefs'
      ? jsonResponse(mode === 'manual' ? { [room.key]: { line: 0 } } : {})
      : jsonResponse({ live: true, quality: '10000', qualities: [{ id: '10000' }], streams }) });
    installFakeFlv(f.env);
    installFakeHls(f.env);
    f.state.currentRoom = room;
    await f.loadWatchRoom(room);
    await f.flush();
    assert.ok(f.player.hls);
    f.env.degradeQuality();
    await f.flush();
    assert.equal(Boolean(f.player.flv), mode === 'auto', mode);
    assert.equal(f.player.quality, '10000');
    assert.equal(f.resolveCalls().length, 1);
  }
});

test('重新联网后缩短连续失败的等待，弹幕恢复只提前一次同房间重试', async () => {
  const f = createFixture({ isDesktop: true });
  const room = f.state.currentRoom = { key: 'douyu:1', platform: 'douyu', roomId: '1' };
  f.env.handleNetworkOffline();
  f.env.handleNetworkOnline();
  await f.advanceBy(0);
  await f.advanceBy(7600);
  assert.equal(f.resolveCalls().length, 4);
  assert.equal(f.timers.get(f.player.retryTimer).ms, 3000);
  f.env.applySendCapability = f.env.setDanmakuOverlay = () => {};
  const notify = () => {
    f.env.applyDanmakuStatus(room, { state: 'connecting' });
    f.env.applyDanmakuStatus(room, { state: 'connected' });
  };
  f.player.userPaused = true;
  notify();
  assert.equal(f.resolveCalls().length, 4);
  f.player.userPaused = false;
  notify();
  await f.advanceBy(50);
  assert.equal(f.resolveCalls().length, 5);
  notify();
  await f.advanceBy(3100);
  assert.equal(f.resolveCalls().length, 5);
});

test('重新联网后画面先恢复，只提醒同房间仍在等待重试的弹幕一次', async () => {
  const f = createFixture({ isDesktop: true, onFetch: async url => url === '/api/prefs' ? jsonResponse({}) :
    jsonResponse({ live: true, streams: [{ type: 'flv', url: '/resume.flv' }] }) });
  installFakeFlv(f.env);
  const calls = [];
  f.win.livehub.danmaku = { recoverChat: (...args) => calls.push(args) };
  const room = f.state.currentRoom = { platform: 'douyu', roomId: '1', key: 'douyu:1' };
  f.env.startDanmaku(room);
  f.env.handleNetworkOffline();
  f.env.handleNetworkOnline();
  await f.advanceBy(0);
  f.env.applySendCapability = f.env.setDanmakuOverlay = () => {};
  f.env.applyDanmakuStatus(room, { state: 'reconnecting' });
  assert.equal(calls.length, 1);
  f.video.dispatchEvent(new Event('playing'));
  f.video.dispatchEvent(new Event('playing'));
  assert.deepEqual(calls, [['douyu', '1'], ['douyu', '1']]);
});
