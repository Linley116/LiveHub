import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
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
    static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest_parsed', FRAG_BUFFERED: 'frag_buffered' };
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
    off(event, fn) { if (this.handlers.get(event) === fn) this.handlers.delete(event); }
    emit(event, ...args) { this.handlers.get(event)?.(...args); }
    destroy() { this.destroyed = true; }
  }
  env.Hls = env.window.Hls = FakeHls;
  return instances;
}

function createFixture({
  livehub,
  online = true,
  hasRvfc = true,
  hasPlaybackQuality = true,
  playRejectError = null,
  onFetch,
} = {}) {
  let monoNow = 10_000;
  let wallNow = 1_700_000_000_000;
  let nextTimerId = 1;
  let nextFrameId = 1;
  const timers = new Map();
  const frames = new Map();
  const nodes = new Map();
  const getNode = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, makeNode());
    return nodes.get(sel);
  };
  const messages = [];
  const fetches = [];
  const hints = [];
  let inFlightResolves = 0;
  let maxInFlightResolves = 0;
  let totalVideoFrames = 0;
  let droppedVideoFrames = 0;

  const video = Object.assign(new EventTarget(), {
    paused: false,
    seeking: false,
    ended: false,
    readyState: 0,
    currentTime: 0,
    duration: Infinity,
    videoWidth: 0,
    videoHeight: 0,
    playbackRate: 1,
    volume: 1,
    muted: true,
    currentSrc: '',
    buffered: { length: 0, start: () => 0, end: () => 0 },
    seekable: { length: 0, start: () => 0, end: () => 0 },
    playCalls: 0,
    pause() { this.paused = true; },
    play() {
      this.playCalls++;
      if (playRejectError) {
        return Promise.reject(playRejectError);
      }
      this.paused = false;
      return Promise.resolve();
    },
    load() {},
    removeAttribute() { this.currentSrc = ''; },
  });
  if (hasRvfc) {
    video.requestVideoFrameCallback = (fn) => {
      const id = nextFrameId++;
      frames.set(id, fn);
      return id;
    };
    video.cancelVideoFrameCallback = (id) => {
      frames.delete(id);
    };
  }
  if (hasPlaybackQuality) {
    video.getVideoPlaybackQuality = () => ({ totalVideoFrames, droppedVideoFrames });
  }
  nodes.set('#watchVideo', video);

  const docTarget = new EventTarget();
  const doc = Object.assign(docTarget, {
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    documentElement: { dataset: {} },
    querySelector: (sel) => getNode(sel),
    querySelectorAll: () => [],
    getElementById: (id) => getNode('#' + id),
    createElement: () => makeNode(),
    head: { append() {} },
  });

  const win = Object.assign(new EventTarget(), {
    livehub,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  });
  const nav = { onLine: online };

  const schedule = (interval) => (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, ms, at: monoNow + ms, interval });
    return id;
  };
  const cancel = (id) => timers.delete(id);

  const defaultFetch = async (url) => {
    if (url === '/api/prefs') return jsonResponse({});
    if (url === '/api/diagnostics') return jsonResponse({ ok: true });
    return jsonResponse({ error: 'fetch failed' }, 502);
  };
  const fetchImpl = async (url, options = {}) => {
    const record = { url, at: monoNow, signal: options.signal };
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
    Date: { now: () => wallNow },
    performance: { now: () => monoNow },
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
    playStream, reconnectLiveStream, startStallProbe, stopStallProbe,
    startPlayWatchdog, bindPlaybackRecovery, RECONNECT_MAX_ATTEMPTS,
  })`;
  const app = runInNewContext(source + '\n' + exportsExpr, env);
  const origShowMessage = env.showPlayerMessage;
  env.showPlayerMessage = (text, kind) => { messages.push({ text, kind, at: monoNow }); return origShowMessage(text, kind); };
  const origShowHint = env.showQualityHint;
  env.showQualityHint = (text) => { hints.push({ text, at: monoNow }); return origShowHint(text); };
  env.loadEngine = async () => {};
  app.bindPlaybackRecovery();

  const flush = async (turns = 6) => {
    for (let i = 0; i < turns; i++) await new Promise(r => setImmediate(r));
  };
  const stepTimers = async (targetMono) => {
    while (true) {
      const next = [...timers.values()]
        .filter(t => t.at <= targetMono)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      const delta = next.at - monoNow;
      monoNow = next.at;
      wallNow += delta;
      if (next.interval) next.at += next.ms;
      else timers.delete(next.id);
      next.fn();
      await flush();
    }
    const delta = targetMono - monoNow;
    monoNow = targetMono;
    wallNow += delta;
    await flush();
  };
  const advanceBy = async (ms, { onTick } = {}) => {
    if (!onTick) {
      await stepTimers(monoNow + ms);
      return;
    }
    const step = 500;
    let remaining = ms;
    while (remaining > 0) {
      const chunk = Math.min(step, remaining);
      onTick(chunk);
      await stepTimers(monoNow + chunk);
      remaining -= chunk;
    }
  };
  const emitFrame = () => {
    totalVideoFrames += 1;
    const pending = [...frames.values()];
    frames.clear();
    for (const fn of pending) fn(monoNow, { presentationTime: monoNow });
  };
  const setWallJump = (delta) => { wallNow += delta; };
  const setSleepJump = (delta) => {
    monoNow += delta;
    wallNow += delta;
    for (const t of timers.values()) {
      if (t.interval) t.at = monoNow;
    }
  };
  const resolveCalls = () => fetches.filter(f => String(f.url).startsWith('/api/resolve'));
  const diagCalls = () => fetches.filter(f => String(f.url).startsWith('/api/diagnostics'));

  return {
    ...app,
    env,
    win,
    doc,
    nav,
    video,
    timers,
    frames,
    messages,
    hints,
    resolveCalls,
    diagCalls,
    getNode,
    getMaxInFlightResolves: () => maxInFlightResolves,
    getInFlightResolves: () => inFlightResolves,
    setTotalVideoFrames: (n) => { totalVideoFrames = n; },
    getTotalVideoFrames: () => totalVideoFrames,
    setPlayRejectError: (err) => { playRejectError = err; },
    emitFrame,
    setWallJump,
    setSleepJump,
    flush,
    advanceBy,
    now: () => monoNow,
  };
}

function makeRoom(platform = 'huya', roomId = '100') {
  return { platform, roomId, key: `${platform}:${roomId}`, live: true, title: '测试房间' };
}

test('FLV 起播拿到线路但无 ready/playing 且无视频帧，宽限后自动重连并保留房间和画质', async () => {
  let resolveCount = 0;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      resolveCount++;
      return jsonResponse({
        live: true,
        quality: '2000',
        qualities: [{ id: '2000', name: '超清' }, { id: '1000', name: '高清' }],
        streams: [{ type: 'flv', url: `/mock-${resolveCount}.flv` }],
      });
    },
  });
  installFakeFlv(f.env);
  const room = makeRoom('huya', '100');
  await f.enterWatchRoom(room);
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.player.quality, '2000');

  // 起播宽限期内不应误触发（例如 10s）
  await f.advanceBy(10_000);
  assert.equal(f.resolveCalls().length, 1);

  // 超过起播宽限期（12s+）仍无帧，触发一次自动重连，保留房间和画质
  await f.advanceBy(3_000);
  assert.equal(f.resolveCalls().length, 2);
  assert.match(f.resolveCalls()[1].url, /platform=huya&room=100&ratio=2000&fresh=1/);
  assert.equal(f.state.currentRoom.key, 'huya:100');
  assert.equal(f.player.quality, '2000');
  assert.ok(f.messages.some(m => m.kind === 'error' && /画面|停滞|卡住|重连/.test(m.text)));
  assert.equal(f.getMaxInFlightResolves(), 1);

  // 第二次拿到流后正常出帧，不再重复重连
  f.video.readyState = 4;
  f.video.videoWidth = 1280;
  f.video.videoHeight = 720;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(15_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.resolveCalls().length, 2);
});

test('HLS 起播和换线重建时都只保留约 30 秒已播缓冲', async () => {
  const f = createFixture();
  const engines = installFakeHls(f.env);
  await f.playStream({ type: 'hls', url: '/first.m3u8' });
  await f.playStream({ type: 'hls', url: '/alternate.m3u8' });

  assert.equal(engines.length, 2);
  assert.equal(engines[0].destroyed, true);
  for (const { config } of engines) {
    assert.equal(config.backBufferLength, 30);
    assert.equal(config.maxBufferLength, 30);
    assert.equal(config.maxMaxBufferLength, 60);
  }
  f.stopWatchRoom();
});

async function prepareHlsStart(platform = 'bilibili', desktop = true) {
  const f = createFixture({ livehub: { isDesktop: desktop } });
  f.state.currentRoom = makeRoom(platform);
  f.video.autoplay = true;
  const engines = installFakeHls(f.env);
  await f.playStream({ type: 'hls', url: '/test.m3u8' });
  engines[0].emit('manifest_parsed');
  return { ...f, engine: engines[0] };
}

test('B 站桌面 HLS 等待连续短分片，容忍 fMP4 首帧偏移，第二片到达立即播放', async () => {
  const f = await prepareHlsStart();
  assert.equal(f.video.autoplay, false);
  let end = 1;
  f.video.buffered = { length: 1, start: () => 0.067, end: () => end };
  f.engine.emit('frag_buffered');
  await f.advanceBy(80);
  assert.equal(f.video.playCalls, 0);
  end = 2;
  f.engine.emit('frag_buffered');
  assert.equal(f.video.playCalls, 1);
  assert.equal(f.engine.handlers.has('frag_buffered'), false);
  await f.advanceBy(800);
  assert.equal(f.video.playCalls, 1);
  f.stopWatchRoom();
  assert.equal(f.video.autoplay, true);
});

test('B 站 HLS 不跨缓冲空洞，不因重复通知延长等待', async () => {
  const f = await prepareHlsStart();
  f.video.buffered = { length: 2, start: i => [0, 2][i], end: i => [1, 5][i] };
  f.video.dispatchEvent(new Event('canplay'));
  await f.advanceBy(749);
  f.engine.emit('frag_buffered');
  assert.equal(f.video.playCalls, 0);
  await f.advanceBy(1);
  assert.equal(f.video.playCalls, 1);
  f.stopWatchRoom();
});

test('B 站 HLS 预缓冲期间手动暂停或退出后不再自动播放', async () => {
  for (const exit of [false, true]) {
    const f = await prepareHlsStart();
    f.engine.emit('frag_buffered');
    if (exit) f.stopWatchRoom();
    else f.player.userPaused = true;
    await f.advanceBy(800);
    assert.equal(f.video.playCalls, 0);
    assert.equal(f.engine.handlers.has('frag_buffered'), false);
    assert.equal(getEventListeners(f.video, 'canplay').length, 0);
    if (!exit) f.stopWatchRoom();
  }
});

test('其他平台和浏览器 HLS 仍在解析清单后立即起播', async () => {
  for (const [platform, desktop] of [['douyin', true], ['bilibili', false]]) {
    const f = await prepareHlsStart(platform, desktop);
    assert.equal(f.video.playCalls, 1);
    assert.equal(f.video.autoplay, true);
    f.stopWatchRoom();
  }
});

test('B 站 HLS 预缓冲中切台取消旧回调，手动播放后不再触发定时起播', async () => {
  const f = await prepareHlsStart();
  f.engine.emit('frag_buffered');
  const oldCheck = f.engine.handlers.get('frag_buffered');
  f.state.currentRoom = makeRoom('bilibili', '101');
  await f.playStream({ type: 'hls', url: '/next.m3u8' });
  assert.equal(f.engine.destroyed, true);
  oldCheck();
  await f.advanceBy(800);
  assert.equal(f.video.playCalls, 0);
  f.video.dispatchEvent(new Event('canplay'));
  await f.video.play();
  f.video.dispatchEvent(new Event('play'));
  f.video.pause();
  await f.advanceBy(800);
  assert.equal(f.video.playCalls, 1);
  assert.equal(f.video.paused, true);
  f.stopWatchRoom();
  assert.equal(f.video.autoplay, true);
});

test('HLS 起播后持续卡死（currentTime 和帧均停止），自动重连并恢复成功', async () => {
  let resolveCount = 0;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      resolveCount++;
      return jsonResponse({
        live: true,
        quality: '10000',
        qualities: [{ id: '10000', name: '原画' }],
        streams: [{ type: 'hls', url: `/mock-${resolveCount}.m3u8` }],
      });
    },
  });
  installFakeHls(f.env);
  await f.enterWatchRoom(makeRoom('bilibili', '200'));
  await f.flush();
  assert.equal(f.resolveCalls().length, 1);

  // 正常起播 4s
  f.video.readyState = 4;
  f.video.videoWidth = 1280;
  f.video.videoHeight = 720;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(4_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.resolveCalls().length, 1);

  // 短暂缓冲 6s 不应误触发
  await f.advanceBy(6_000);
  assert.equal(f.resolveCalls().length, 1);

  // 持续停滞超过 10s，触发自动重连
  await f.advanceBy(5_000);
  assert.equal(f.resolveCalls().length, 2);
  assert.match(f.resolveCalls()[1].url, /platform=bilibili&room=200&qn=10000&fresh=1/);

  // 恢复后继续出帧，保持稳定
  f.video.readyState = 4;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(15_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.resolveCalls().length, 2);
});

test('播放头 currentTime 持续前进但视频长时间停止出帧，仍能检测并重连', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live: true,
        quality: '2000',
        qualities: [{ id: '2000', name: '超清' }],
        streams: [{ type: 'flv', url: '/audio-only-stuck.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '300'));
  await f.flush();

  f.video.readyState = 4;
  f.video.videoWidth = 1280;
  f.video.videoHeight = 720;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(2_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.resolveCalls().length, 1);

  // currentTime 继续前进，但不再出帧（模拟解码器卡死/黑屏只走音频）
  await f.advanceBy(11_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
    },
  });
  assert.equal(f.resolveCalls().length, 2);
  assert.equal(f.getMaxInFlightResolves(), 1);
});

test('无逐帧 API（无 rVFC 和 getVideoPlaybackQuality）时安全降级到状态和时间进度', async () => {
  const f = createFixture({
    hasRvfc: false,
    hasPlaybackQuality: false,
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live: true,
        quality: '2000',
        streams: [{ type: 'flv', url: '/fallback.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '400'));
  await f.flush();

  // 正常起播（无帧 API，依赖 currentTime 前进 + readyState >= 2）
  f.video.readyState = 4;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(15_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
    },
  });
  assert.equal(f.resolveCalls().length, 1);

  // currentTime 停滞超过 10s，降级逻辑仍能触发恢复
  await f.advanceBy(11_000);
  assert.equal(f.resolveCalls().length, 2);
});

test('连续收到 playing 却不出帧时，退避和重试上限仍然有效（防无限重试）', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live: true,
        quality: '2000',
        streams: [{ type: 'flv', url: '/fake-playing.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '500'));
  await f.flush();

  // 每次重连都假装触发 playing 且 readyState = 4，但从不产出视频帧
  const simulateFakePlaying = () => {
    f.video.readyState = 4;
    f.video.paused = false;
    f.video.dispatchEvent(new Event('playing'));
  };

  simulateFakePlaying();
  // 跑足够长时间，覆盖 1 次初始 + 8 次指数退避重试 + 额外等待确认停止
  for (let i = 0; i < 16; i++) {
    await f.advanceBy(45_000, {
      onTick: () => {
        if (!f.player.resolving && !f.player.needsReconnect && f.player.engineEvents) {
          simulateFakePlaying();
        }
      },
    });
  }

  // 初始 1 次 + 首次假死立即重连 1 次 + 最多 RECONNECT_MAX_ATTEMPTS 次指数退避定时重试
  assert.equal(f.resolveCalls().length, 2 + f.RECONNECT_MAX_ATTEMPTS);
  assert.equal(f.player.needsReconnect, true);
  assert.ok(f.messages.some(m => m.kind === 'error' && /多次重连失败/.test(m.text)));
  assert.equal(f.timers.size > 0, true); // 采样定时器仍在，但无重试定时器
  assert.equal(f.player.retryTimer, null);
});

test('正常传送的纯黑/静态画面（持续出帧且时间前进）不应误触发重连', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live: true,
        quality: '2000',
        streams: [{ type: 'flv', url: '/static-black.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '600'));
  await f.flush();

  f.video.readyState = 4;
  f.video.videoWidth = 1280;
  f.video.videoHeight = 720;
  f.video.dispatchEvent(new Event('playing'));

  // 持续 60s 正常出帧，不做像素扫描，不应误判为黑屏
  await f.advanceBy(60_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.resolveCalls().length, 1);
});

test('手动暂停、浏览器阻止播放、跳转、隐藏窗口、睡眠唤醒和系统时间跳变均不误判', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live: true,
        quality: '2000',
        streams: [{ type: 'flv', url: '/guard-cases.flv' }],
      });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '700'));
  await f.flush();

  f.video.readyState = 4;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(2_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });

  // 1. 手动暂停 30s，不误判且不自动恢复播放
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  assert.equal(f.player.userPaused, true);
  await f.advanceBy(30_000);
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.video.paused, true);

  // 继续播放后重新给观察时间（即使暂时 6s 无帧也不触发）
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  assert.equal(f.player.userPaused, false);
  await f.advanceBy(6_000);
  assert.equal(f.resolveCalls().length, 1);

  // 2. 跳转（seeking）期间 20s 不误判
  f.video.seeking = true;
  await f.advanceBy(20_000);
  assert.equal(f.resolveCalls().length, 1);
  f.video.seeking = false;

  // 3. 窗口隐藏/最小化 30s 不误判，恢复前台后重新给观察时间
  f.doc.hidden = true;
  f.doc.visibilityState = 'hidden';
  f.doc.dispatchEvent(new Event('visibilitychange'));
  await f.advanceBy(30_000);
  assert.equal(f.resolveCalls().length, 1);
  f.doc.hidden = false;
  f.doc.visibilityState = 'visible';
  f.doc.dispatchEvent(new Event('visibilitychange'));
  await f.advanceBy(6_000);
  assert.equal(f.resolveCalls().length, 1);

  // 4. 系统时间向后跳变 1 小时（单调时钟正常），不应误判
  f.setWallJump(-3_600_000);
  await f.advanceBy(2_000, {
    onTick: (dt) => {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.resolveCalls().length, 1);

  // 5. 睡眠唤醒（单调时钟突跳 25s）重置观察窗口，不立即误判
  f.setSleepJump(25_000);
  await f.advanceBy(1_000);
  assert.equal(f.resolveCalls().length, 1);
});

test('浏览器阻止自动播放时不误判假死也不强行循环 play()', async () => {
  const err = new Error('play() failed because user did not interact');
  err.name = 'NotAllowedError';
  const f = createFixture({
    playRejectError: err,
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live: true,
        quality: '2000',
        streams: [{ type: 'hls', url: '/autoplay-blocked.m3u8' }],
      });
    },
  });
  const hlsInstances = installFakeHls(f.env);
  await f.enterWatchRoom(makeRoom('bilibili', '800'));
  await f.flush();
  hlsInstances[0].emit('manifest_parsed');
  await f.flush();
  await f.advanceBy(25_000);
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.video.playCalls, 1);
});

test('切台、退出、未开播和离线时不误判，且无定时器/回调/监听残留', async () => {
  let live = true;
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({
        live,
        quality: '2000',
        streams: live ? [{ type: 'flv', url: '/cleanup.flv' }] : [],
      });
    },
  });
  installFakeFlv(f.env);

  // 离线进房不误判
  f.nav.onLine = false;
  await f.enterWatchRoom(makeRoom('huya', '900'));
  await f.advanceBy(20_000);
  assert.equal(f.resolveCalls().length, 0);

  // 未开播不误判
  f.nav.onLine = true;
  f.win.dispatchEvent(new Event('online'));
  live = false;
  await f.enterWatchRoom(makeRoom('huya', '901'));
  await f.advanceBy(20_000);
  assert.equal(f.resolveCalls().length, 1);

  // 切台并退出后彻底清理
  live = true;
  await f.enterWatchRoom(makeRoom('huya', '902'));
  await f.flush();
  const lateFrame = [...f.frames.values()][0];
  await f.enterWatchRoom(makeRoom('huya', '903'));
  await f.flush();
  lateFrame?.(f.now(), { presentationTime: f.now() });
  f.stopWatchRoom();
  await f.advanceBy(30_000);
  assert.equal(f.timers.size, 0);
  assert.equal(f.frames.size, 0);
  assert.equal(getEventListeners(f.video, 'playing').length, 0);
  assert.equal(f.resolveCalls().length, 3);
});

test('13.1 每次只出一帧就停流仍受重试上限约束，稳定播放后可重置计数且手动重连可用', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/one-frame.flv' }] });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '1310'));
  await f.flush();

  const emitOneFrame = () => {
    f.video.readyState = 4;
    f.video.paused = false;
    f.video.dispatchEvent(new Event('playing'));
    f.emitFrame();
  };

  let last = null;
  await f.advanceBy(240_000, {
    onTick() {
      if (f.player.flv && last !== f.player.flv) {
        emitOneFrame();
        last = f.player.flv;
      }
    },
  });
  const callsAfterBurst = f.resolveCalls().length;
  assert.ok(callsAfterBurst <= 2 + f.RECONNECT_MAX_ATTEMPTS, `240s 内取流 ${callsAfterBurst} 次`);
  assert.equal(f.player.needsReconnect, true);
  assert.equal(f.player.retryTimer, null);

  // 手动点击重连仍可发起新请求
  f.video.paused = true;
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  await f.flush();
  assert.equal(f.resolveCalls().length, callsAfterBurst + 1);
  assert.equal(f.player.reconnectAttempt, 0);

  // 稳定播放（连续多帧、持续 >=3s 且时间推进 >=1s）后故障状态清零
  f.video.readyState = 4;
  f.video.paused = false;
  f.video.dispatchEvent(new Event('playing'));
  await f.advanceBy(4_000, {
    onTick(dt) {
      f.video.currentTime += dt / 1000;
      f.emitFrame();
    },
  });
  assert.equal(f.player.reconnectAttempt, 0);
  assert.equal(f.player.awaitingHealthyPlay, false);
  assert.equal(f.player.stallRetry, false);

  // 稳定播放后遇到新故障仍能立即发起新一轮恢复
  const stableCalls = f.resolveCalls().length;
  await f.advanceBy(11_000);
  assert.equal(f.resolveCalls().length, stableCalls + 1);
  f.stopWatchRoom();
});

test('13.2 全部丢帧时可检出画面停滞；仅 quality API 时支持少量丢帧与计数器重置', async () => {
  // 场景 A：有 rVFC，首帧后仅 total/dropped 同步增长
  const f1 = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/all-dropped.flv' }] });
    },
  });
  installFakeFlv(f1.env);
  await f1.enterWatchRoom(makeRoom('huya', '1320'));
  await f1.flush();
  f1.video.readyState = 4;
  f1.video.paused = false;
  f1.video.dispatchEvent(new Event('playing'));
  f1.emitFrame();
  let dropped = 0;
  f1.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: dropped + 1, droppedVideoFrames: dropped });
  await f1.advanceBy(30_000, {
    onTick() {
      dropped += 12;
      f1.video.currentTime += 0.5;
    },
  });
  assert.ok(f1.resolveCalls().length > 1, `连续丢帧 ${dropped} 帧仍未重连`);
  f1.stopWatchRoom();

  // 场景 B：无 rVFC，仅 getVideoPlaybackQuality；少量丢帧不误判、计数器重置后能恢复、全部丢帧会重连
  const f2 = createFixture({
    hasRvfc: false,
    hasPlaybackQuality: true,
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/quality-only.flv' }] });
    },
  });
  installFakeFlv(f2.env);
  await f2.enterWatchRoom(makeRoom('huya', '1321'));
  await f2.flush();
  let total = 10;
  let drop = 1;
  f2.video.getVideoPlaybackQuality = () => ({ totalVideoFrames: total, droppedVideoFrames: drop });
  f2.video.readyState = 4;
  f2.video.paused = false;
  f2.video.dispatchEvent(new Event('playing'));

  // 少量丢帧（有效帧持续增长），15s 内不应误判
  await f2.advanceBy(15_000, {
    onTick() {
      total += 15;
      drop += 2;
      f2.video.currentTime += 0.5;
    },
  });
  assert.equal(f2.resolveCalls().length, 1);

  // 计数器重置回 0 后继续少量丢帧，不应误判
  total = 0;
  drop = 0;
  await f2.advanceBy(12_000, {
    onTick() {
      total += 12;
      drop += 1;
      f2.video.currentTime += 0.5;
    },
  });
  assert.equal(f2.resolveCalls().length, 1);

  // 转为全部丢帧（有效渲染帧不再增长），应检出停滞并重连
  await f2.advanceBy(15_000, {
    onTick() {
      total += 12;
      drop += 12;
      f2.video.currentTime += 0.5;
    },
  });
  assert.ok(f2.resolveCalls().length > 1);
  f2.stopWatchRoom();
});

test('13.3 旧房间与已退出房间的延迟 NotAllowedError 不会影响新房间，当前房间限制仍生效', async () => {
  const f = createFixture({
    onFetch: async (url) => {
      if (url === '/api/prefs') return jsonResponse({});
      if (url === '/api/diagnostics') return jsonResponse({ ok: true });
      return jsonResponse({ live: true, streams: [{ type: 'flv', url: '/room.flv' }] });
    },
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom('huya', '1331'));
  await f.flush();
  f.video.readyState = 4;
  f.video.paused = false;
  f.video.dispatchEvent(new Event('playing'));
  f.emitFrame();

  // 在旧房间暂停后手动恢复播放，制造延迟的 NotAllowedError
  let rejectOld;
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  const origPlay = f.video.play;
  f.video.play = () => new Promise((_, reject) => { rejectOld = reject; });
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  f.video.play = origPlay;

  // 切到新房间后旧请求才拒绝
  await f.enterWatchRoom(makeRoom('huya', '1332'));
  await f.flush();
  rejectOld(Object.assign(new Error('old room blocked'), { name: 'NotAllowedError' }));
  await f.flush();
  assert.equal(f.player.autoplayBlocked, false);

  await f.advanceBy(30_000);
  const newRoomRequests = f.resolveCalls().filter(c => /room=1332(&|$)/.test(c.url)).length;
  assert.ok(newRoomRequests > 1, `新房间取流 ${newRoomRequests} 次`);

  // 当前房间真实的手动播放 NotAllowedError 仍生效
  f.player.phase = 'playing';
  f.video.paused = false;
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  f.video.play = () => Promise.reject(Object.assign(new Error('real block'), { name: 'NotAllowedError' }));
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  await f.flush();
  assert.equal(f.player.autoplayBlocked, true);

  // 已退出房间后的延迟拒绝被忽略
  f.video.play = () => new Promise((_, reject) => { rejectOld = reject; });
  f.player.autoplayBlocked = false;
  f.video.paused = true;
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  f.stopWatchRoom();
  rejectOld(Object.assign(new Error('after stop'), { name: 'NotAllowedError' }));
  await f.flush();
  assert.equal(f.player.autoplayBlocked, false);
});

async function createRecoveryFixture(hasRvfc, platform = 'huya') {
  const f = createFixture({
    hasRvfc,
    onFetch: async url => url.startsWith('/api/resolve')
      ? jsonResponse({ live: true, streams: [{ type: 'flv', url: '/sparse.flv' }] })
      : jsonResponse({}),
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom(platform));
  await f.flush();
  return f;
}

for (const hasRvfc of [true, false]) {
  const source = hasRvfc ? '逐帧回调' : '有效帧计数';
  test(`${source}：停顿 9 秒才送达的第 4 帧不能清零重试次数`, async () => {
    const f = await createRecoveryFixture(hasRvfc);
    let engine, elapsed;
    await f.advanceBy(600_000, {
      onTick(dt) {
        if (!f.player.flv) return;
        if (engine !== f.player.flv) {
          engine = f.player.flv;
          elapsed = 0;
          f.video.currentTime = 0;
          f.video.readyState = 4;
          f.video.paused = false;
          f.video.dispatchEvent(new Event('playing'));
        }
        // 模拟音频一直推进，视频只在 0.5、1、1.5、10.5 秒提交画面。
        f.video.currentTime = elapsed / 1000;
        if ([500, 1000, 1500, 10500].includes(elapsed)) f.emitFrame();
        elapsed += dt;
      },
    });
    assert.equal(f.resolveCalls().length, 2 + f.RECONNECT_MAX_ATTEMPTS);
    assert.equal(f.getMaxInFlightResolves(), 1);
    assert.equal(f.player.retryTimer, null);
    assert.ok(f.messages.some(m => m.text.includes('多次重连失败')));
    f.stopWatchRoom();
  });
}

test('帧间隔过长仅重新观察，后续持续出帧才结束退避', async () => {
  const f = await createRecoveryFixture(true);
  // 前两条线路无帧，等到第 1 次定时重试完成。
  await f.advanceBy(26_000);
  assert.equal(f.resolveCalls().length, 3);
  assert.equal(f.player.reconnectAttempt, 1);
  f.video.readyState = 4;
  f.video.paused = false;
  f.video.dispatchEvent(new Event('playing'));
  const frameAfter = async ms => {
    await f.advanceBy(ms, { onTick: dt => { f.video.currentTime += dt / 1000; } });
    f.emitFrame();
  };
  f.emitFrame();
  await frameAfter(500);
  await frameAfter(500);
  await frameAfter(9_000);
  assert.equal(f.player.reconnectAttempt, 1);
  await frameAfter(1000);
  await frameAfter(1000);
  assert.equal(f.player.reconnectAttempt, 1);
  await frameAfter(1000);
  assert.equal(f.player.reconnectAttempt, 0);
  assert.equal(f.player.awaitingHealthyPlay, false);
  assert.equal(f.resolveCalls().length, 3);
  f.stopWatchRoom();
});

function setHidden(f, hidden) {
  f.doc.hidden = hidden;
  f.doc.visibilityState = hidden ? 'hidden' : 'visible';
  f.doc.dispatchEvent(new Event('visibilitychange'));
}

test('后台到期的重试不取流、不消耗次数，恢复只执行一次，退出后失效', async () => {
  const f = createFixture();
  await f.enterWatchRoom(makeRoom());
  await f.flush();
  assert.ok(f.player.retryTimer);
  setHidden(f, true);
  await f.advanceBy(65_000);
  assert.equal(f.resolveCalls().length, 1);
  assert.equal(f.player.reconnectAttempt, 0);
  setHidden(f, false);
  setHidden(f, false);
  await f.flush();
  assert.equal(f.resolveCalls().length, 2);
  assert.equal(f.player.reconnectAttempt, 1);
  setHidden(f, true);
  await f.advanceBy(20_000);
  f.stopWatchRoom();
  setHidden(f, false);
  await f.advanceBy(60_000);
  assert.equal(f.resolveCalls().length, 2);
  assert.equal(f.frames.size, 0);
});

test('隐藏时停止诊断和弹幕绘制，恢复不重复注册或误判停滞', async () => {
  const f = createFixture({ onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
    ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}) });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom());
  await f.flush();
  f.emitFrame();
  f.player.overlay = true;
  const intervals = () => [...f.timers.values()].filter(t => t.interval).length;
  const initial = intervals();
  setHidden(f, true);
  assert.equal(initial, 3); // 缓冲控制、诊断采样、定期报告。菜单复用诊断采样。
  assert.equal(intervals(), 1);
  assert.equal(f.frames.size, 0);
  assert.equal(f.env.pushDanmaku({ content: 'hidden' }), null);
  const before = f.diagCalls().length;
  await f.advanceBy(65_000);
  assert.equal(f.diagCalls().length, before);
  setHidden(f, false);
  setHidden(f, false);
  assert.equal(intervals(), initial);
  assert.equal(f.frames.size, 1);
  await f.advanceBy(6000);
  assert.equal(f.resolveCalls().length, 1);
});

test('已起播的后台断流继续重试，画中画也不因主窗口隐藏阻塞取流', async () => {
  for (const pip of [false, true]) {
    const f = createFixture({ onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
      ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}) });
    installFakeFlv(f.env);
    await f.enterWatchRoom(makeRoom());
    await f.flush();
    if (pip) f.doc.pictureInPictureElement = f.video;
    else f.video.dispatchEvent(new Event('playing'));
    f.env.scheduleReconnectRetry('网络中断');
    setHidden(f, true);
    await f.advanceBy(3000);
    assert.equal(f.resolveCalls().length, 2);
    setHidden(f, false);
    await f.flush();
    assert.equal(f.resolveCalls().length, 2);
    f.stopWatchRoom();
    assert.equal(f.player.playedInRoom, false);
  }
});

test('隐藏时已排定的画面停滞重试等待前台，期间手动暂停取消恢复', async () => {
  const f = createFixture({ onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
    ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}) });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom());
  await f.flush();
  f.video.dispatchEvent(new Event('playing'));
  f.player.awaitingHealthyPlay = true;
  await f.reconnectLiveStream('画面停滞', { fromStall: true });
  assert.ok(f.player.retryTimer);
  setHidden(f, true);
  await f.advanceBy(5000);
  assert.equal(f.resolveCalls().length, 1);
  f.video.paused = false;
  f.getNode('#togglePlay').dispatchEvent(new Event('click'));
  setHidden(f, false);
  await f.advanceBy(30_000);
  assert.equal(f.player.userPaused, true);
  assert.equal(f.resolveCalls().length, 1);
});

test('最小化解除节流后页面即使报告可见也不会重启探针和弹幕', async () => {
  let minimize;
  const f = createFixture({
    livehub: { onMinimized(fn) { minimize = fn; } },
    onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
      ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}),
  });
  installFakeFlv(f.env);
  await f.enterWatchRoom(makeRoom());
  await f.flush();
  f.emitFrame();
  f.player.overlay = true;
  minimize(true);
  setHidden(f, true);
  setHidden(f, false);
  assert.equal(f.frames.size, 0);
  assert.equal(f.env.pushDanmaku({ content: 'hidden' }), null);
  minimize(false);
  minimize(false);
  assert.equal(f.frames.size, 1);
  assert.equal(f.resolveCalls().length, 1);
});

test('静音 FLV 恢复只追回可证实的积压，保留原缓冲且不跨会话跳播', async () => {
  for (const [scenario, expected] of [
    ['lag', 20], ['small-growth', 14], ['normal-clock', 20],
    ['paused', 14], ['other-session', 14], ['sound', 14],
    ['seeking', 14], ['gap', 14], ['thin', 18], ['limited-growth', 16],
  ]) {
    let minimize;
    const f = createFixture({
      livehub: { onMinimized(fn) { minimize = fn; } },
      onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
        ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}),
    });
    installFakeFlv(f.env);
    await f.enterWatchRoom(makeRoom());
    await f.flush();
    f.emitFrame();
    const video = f.video;
    let edge = scenario === 'thin' ? 11 : 15;
    Object.assign(video, {
      currentTime: 10, paused: false, readyState: 4, muted: scenario !== 'sound', volume: 1,
      buffered: { length: 1, start: () => 0, end: () => edge },
    });
    if (scenario === 'lag') { video.paused = true; f.player.phase = 'playing'; }
    minimize(true);
    await f.advanceBy(10_000);
    video.currentTime = scenario === 'normal-clock' ? 20 : 14;
    edge = ({ 'small-growth': 20, 'limited-growth': 21, thin: 21, 'normal-clock': 31 })[scenario] ?? 26;
    if (scenario === 'paused') f.player.userPaused = video.paused = true;
    if (scenario === 'seeking') video.seeking = true;
    if (scenario === 'other-session') f.player.playSeq++;
    if (scenario === 'gap') video.buffered.start = () => 18;
    minimize(false);
    minimize(false);
    assert.equal(video.currentTime, expected, scenario);
    assert.equal(video.playbackRate, 1);
    assert.equal(f.resolveCalls().length, 1);
    f.stopWatchRoom();
  }
});

test('全屏短暂遮挡同时触发桌面和网页隐藏时保留弹幕，长时间后台及退出立即回收到期任务', async () => {
  let minimize;
  const f = createFixture({ livehub: { onMinimized(fn) { minimize = fn; } } });
  const layer = f.getNode('#danmakuOverlay');
  let cleared = 0;
  layer.childElementCount = 1;
  layer.replaceChildren = () => { cleared++; layer.childElementCount = 0; };
  minimize(true);
  setHidden(f, true);
  await f.advanceBy(350);
  setHidden(f, false);
  minimize(false);
  await f.advanceBy(2000);
  assert.equal(cleared, 0);
  minimize(true);
  await f.advanceBy(1600);
  assert.equal(cleared, 1);
  minimize(false);
  layer.childElementCount = 1;
  setHidden(f, true);
  f.env.setDanmakuOverlay(false);
  assert.equal(cleared, 2);
  await f.advanceBy(2000);
  assert.equal(cleared, 2);
});

test('桌面静音最小化的系统暂停立即续播，每次隐藏最多尝试一次，尊重用户暂停', async () => {
  for (const mode of ['pause-first', 'hide-first', 'user', 'blocked', 'seeking', 'sound', 'offline', 'ended']) {
    let minimize;
    const f = createFixture({
      livehub: { onMinimized(fn) { minimize = fn; } },
      onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
        ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}),
    });
    installFakeFlv(f.env);
    await f.enterWatchRoom(makeRoom());
    await f.flush();
    f.emitFrame();
    await f.advanceBy(500);
    f.player.phase = 'playing';
    const v = f.video;
    Object.assign(v, { paused: false, muted: mode !== 'sound', readyState: 4, currentTime: 12 });
    const calls = v.playCalls;
    if (mode === 'user') f.player.userPaused = true;
    if (mode === 'blocked') f.player.autoplayBlocked = true;
    if (mode === 'offline') f.nav.onLine = false;
    if (mode === 'seeking') v.seeking = true;
    if (mode === 'ended') v.ended = true;
    if (mode !== 'pause-first') minimize(true);
    v.paused = true;
    v.dispatchEvent(new Event('pause'));
    if (mode === 'pause-first') minimize(true);
    const resume = mode.endsWith('first');
    assert.equal(v.playCalls, calls + Number(resume), mode);
    v.paused = true;
    v.dispatchEvent(new Event('pause'));
    assert.equal(v.playCalls, calls + Number(resume), mode);
    f.stopWatchRoom();
  }
});

test('抖音低帧率恢复后，持续出帧且播放时间同步推进才清除退避', async () => {
  for (const mode of ['stable', 'skipped', 'frozen', 'gaps', 'jump', 'short', 'waiting', 'other', 'long']) {
    const f = await createRecoveryFixture(true, mode === 'other' ? 'huya' : 'douyin');
    await f.advanceBy(26_000);
    assert.equal(f.player.reconnectAttempt, 1);
    Object.assign(f.video, { readyState: 4, paused: false });
    f.video.dispatchEvent(new Event('playing'));
    f.emitFrame();
    const intervals = {
      gaps: [3000, 500, 3500, 2500],
      skipped: [2000, 2000, 4000, 2000],
      long: [2000, 2000, 6000, 2000],
    }[mode] || [3000, 3000, 3000, 3000];
    for (const ms of intervals) {
      await f.advanceBy(ms, { onTick: dt => {
        if (mode !== 'frozen') f.video.currentTime += dt / 1000;
      } });
      if (mode === 'waiting' && f.video.currentTime === 6) f.env.onPlaybackStarved();
      if (mode === 'jump') f.video.currentTime += 2;
      if (mode === 'short' && f.video.currentTime >= 9) break;
      f.emitFrame();
    }
    assert.equal(f.player.reconnectAttempt, ['stable', 'skipped'].includes(mode) ? 0 : 1, mode);
    assert.equal(f.resolveCalls().length, 3, mode);
    f.stopWatchRoom();
  }
});

test('抖音最小化、画面停滞与自动重连均保留当前路由，只有返回目录才拆流', async () => {
  let minimize;
  const f = createFixture({
    livehub: { onMinimized(fn) { minimize = fn; } },
    onFetch: async url => jsonResponse(url.startsWith('/api/resolve')
      ? { live: true, streams: [{ type: 'flv', url: '/mock.flv' }] } : {}),
  });
  installFakeFlv(f.env);
  const room = makeRoom('douyin');
  f.state.rooms = [room];
  const hash = '#/room/' + encodeURIComponent(room.key);
  f.env.location.hash = hash;
  await f.env.handleRoute();
  await f.flush();
  Object.assign(f.video, { muted: true, paused: false, readyState: 4 });
  f.video.dispatchEvent(new Event('playing'));
  f.emitFrame();
  minimize(true);
  await f.advanceBy(15_000);
  minimize(false);
  await f.advanceBy(14_000);
  assert.ok(f.resolveCalls().length > 1);
  assert.equal(f.env.location.hash, hash);
  assert.equal(f.state.currentRoom.key, room.key);
  assert.notEqual(f.player.phase, 'idle');
  const before = f.player.playSeq;
  f.env.location.hash = '#/';
  await f.env.handleRoute();
  assert.equal(f.player.phase, 'idle');
  assert.equal(f.player.playSeq, before + 2);
  assert.equal(f.state.currentRoom, null);
});

test('恢复窗口后迟到的后台帧不算新画面，也不能延后停帧保护', async () => {
  const f = await createRecoveryFixture(true);
  Object.assign(f.video, { readyState: 4, paused: false });
  f.emitFrame();
  setHidden(f, true);
  await f.advanceBy(20000);
  setHidden(f, false);
  const st = f.player.stallState;
  const restoredAt = st.lastFrameAt;
  await f.advanceBy(300);
  const callbacks = [...f.frames.values()];
  f.frames.clear();
  for (const fn of callbacks) fn(f.now(), { presentationTime: restoredAt - 9500, presentedFrames: 620 });
  assert.equal(st.lastFrameAt, restoredAt);
  assert.equal(f.player.frameStats.last, 0);
  assert.equal(f.frames.size, 1);
  await f.advanceBy(40);
  f.emitFrame();
  assert.equal(st.lastFrameAt, f.now());
  assert.equal(f.player.frameStats.frames, 0);
  assert.equal(f.frames.size, 1);
  f.stopWatchRoom();
  assert.equal(f.frames.size, 0);
});

function cadenceFixture() {
  const f = createFixture({ livehub: { isDesktop: true, platform: 'darwin' } });
  const { env, player, video, state } = f;
  state.currentRoom = makeRoom('douyin');
  Object.assign(player, { flv: {}, phase: 'playing', clearing: false });
  Object.assign(video, { readyState: 4, buffered: { length: 1, start: () => 0, end: () => 20 } });
  const controller = new AbortController();
  env.armStallMonitor(video, controller.signal);
  const st = { early: 0, late: 0 };
  let presentedFrames = 0;
  function sample(i, { merged = false, lost = 4, uneven = true } = {}) {
    let mediaTime = 3 * i, presentationTime = mediaTime * 1000;
    for (const [media, display] of [[0,0],[33,17],[17,33],[33,17],[17,33]]) {
      mediaTime += media / 1000;
      presentationTime += uneven ? display : media;
      presentedFrames += merged ? 2 : 1;
      env.observeDouyinCadence(st, { mediaTime, presentationTime, presentedFrames });
    }
    video.currentTime = mediaTime;
    env.checkDouyinCadence(st, video, { totalVideoFrames: i * 180, droppedVideoFrames: i * lost }, i * 3000);
  }
  return { ...f, sample, controller };
}

test('抖音静音 FLV 连续两段出现选帧错位后只对齐一次，保持倍速与播放位置', async () => {
  const f = cadenceFixture();
  f.sample(0);
  f.sample(1);
  assert.equal(f.video.paused, false);
  f.sample(2);
  assert.equal(f.video.paused, true);
  const time = f.video.currentTime;
  await f.advanceBy(8);
  assert.equal(f.video.paused, false);
  assert.equal(f.video.playbackRate, 1);
  assert.equal(f.video.currentTime, time);
  f.sample(3);
  f.sample(4);
  await f.advanceBy(10);
  assert.equal(f.video.playCalls, 1);
});

test('合并回调、单纯长帧、没有实际丢帧、有声和低缓冲均不重对齐', () => {
  for (const opts of [{ merged: true }, { uneven: false }, { lost: 0 }, { audible: true }, { thin: true }]) {
    const f = cadenceFixture();
    if (opts.audible) f.video.muted = false;
    if (opts.thin) f.video.buffered.end = () => f.video.currentTime + 0.5;
    for (let i = 0; i < 3; i++) f.sample(i, opts);
    assert.equal(f.video.paused, false);
  }
});

test('重对齐不会恢复用户暂停、已切走或中断的流', async () => {
  for (const cancel of [
    f => f.getNode('#togglePlay').dispatchEvent(new Event('click')),
    f => f.controller.abort(),
    f => { f.player.stallState = null; },
  ]) {
    const f = cadenceFixture();
    for (let i = 0; i < 3; i++) f.sample(i);
    assert.equal(f.video.paused, true);
    cancel(f);
    await f.advanceBy(20);
    assert.equal(f.video.playCalls, 0);
  }
});

test('重对齐后播放遭拒时保留手动播放入口，不重复暂停', async () => {
  const f = cadenceFixture();
  f.setPlayRejectError(new DOMException('blocked', 'NotAllowedError'));
  for (let i = 0; i < 3; i++) f.sample(i);
  await f.advanceBy(20);
  assert.equal(f.player.autoplayBlocked, true);
  assert.equal(f.player.stallState.realigning, false);
  assert.equal(f.video.playCalls, 1);
  assert.match(f.messages.at(-1).text, /点击播放/);
});

test('单段错位、掉帧中断或看播期间切到后台不能拼接成持续错位', async () => {
  for (const interrupt of [
    f => f.sample(2, { uneven: false }),
    f => { f.doc.hidden = true; f.sample(2); f.doc.hidden = false; },
    f => { f.video.seeking = true; f.sample(2); f.video.seeking = false; },
  ]) {
    const f = cadenceFixture();
    f.sample(0);
    f.sample(1);
    interrupt(f);
    f.sample(3);
    await f.advanceBy(20);
    assert.equal(f.video.playCalls, 0);
  }
});
