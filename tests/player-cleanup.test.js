import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { source } from './web-source.js';
import { runInNewContext } from 'node:vm';

// 执行实际的播放逻辑，跳过首页初始化。用可控的引擎和视频对象模拟异常。
function fixture() {
  const calls = [], frames = new Map(), timers = new Map();
  let id = 0, frameId = 0;
  const video = Object.assign(new EventTarget(), {
    pause() {}, load() { calls.push('reset'); }, removeAttribute() {},
    requestVideoFrameCallback(fn) { frames.set(frameId, fn); return frameId++; },
    cancelVideoFrameCallback(i) { frames.delete(i); },
  });
  const node = { replaceChildren() {}, classList: { toggle() {}, remove() {} }, style: {} };
  const schedule = fn => { timers.set(++id, fn); return id; };
  const cancel = i => timers.delete(i);
  const env = {
    AbortController, console, queueMicrotask,
    window: { matchMedia: () => ({}) },
    document: { querySelector: s => s === '#watchVideo' ? video : node },
    setInterval: schedule, setTimeout: schedule, clearInterval: cancel, clearTimeout: cancel,
  };
  const app = runInNewContext(source + '\n({ player, state, playStream, clearPlayerEngine, stopWatchRoom, startStallProbe, stopStallProbe, startBufferController, startPlayWatchdog, handleFiniteStream })', env);
  Object.assign(env, { loadEngine: async () => {}, syncSoundUI() {}, showPlayerMessage() {}, render() {} });
  app.state.currentRoom = { platform: 'huya', key: 'huya:1' };
  return { ...app, env, video, calls, frames, timers };
}

test('FLV 卸载抛错也要解绑、销毁并重置视频', () => {
  const { player, calls, clearPlayerEngine } = fixture();
  player.flv = {
    pause() {}, unload() { throw Error('模拟卸载故障'); },
    detachMediaElement() { calls.push('detach'); }, destroy() { calls.push('destroy'); },
  };
  clearPlayerEngine();
  assert.deepEqual(calls, ['detach', 'destroy', 'reset']);
  assert.equal(player.flv, null);
});

test('HLS 销毁抛错时仍可退出房间并释放引擎引用', () => {
  const { player, state, stopWatchRoom, calls } = fixture();
  player.hls = { destroy() { throw Error('模拟销毁故障'); } };
  stopWatchRoom();
  assert.equal(player.hls, null);
  assert.equal(state.currentRoom, null);
  assert.deepEqual(calls, ['reset']);
});

test('FLV 初始化失败立即销毁半初始化实例并移除事件监听', async () => {
  const { env, video, calls, player, playStream } = fixture();
  env.mpegts = env.window.mpegts = {
    BaseLoader: class {}, isSupported: () => true, Events: {},
    createPlayer: () => ({
      attachMediaElement() {}, on() {}, load() { throw Error('模拟加载失败'); },
      pause() {}, unload() {}, detachMediaElement() {}, destroy() { calls.push('destroy'); },
    }),
  };
  await playStream({ type: 'flv', url: '/mock.flv' });
  assert.equal(player.flv, null);
  assert.ok(calls.includes('destroy'));
  assert.equal(getEventListeners(video, 'playing').length, 0);
});

test('切台后迟到的逐帧回调不能为新房间额外启动一条采样循环', () => {
  const { startStallProbe, stopStallProbe, frames } = fixture();
  startStallProbe();
  const late = frames.get(0);
  startStallProbe();
  assert.equal(frames.size, 1);
  late(50);
  assert.equal(frames.size, 1);
  stopStallProbe();
  assert.equal(frames.size, 0);
});

test('离开房间时清理短流重试、采样、看门狗和控制条计时器', () => {
  const app = fixture();
  app.startBufferController();
  app.startStallProbe();
  app.startPlayWatchdog();
  app.env.bumpPlayerBar();
  app.player.shortStreams = 4;
  app.handleFiniteStream(15);
  app.stopWatchRoom();
  app.env.bumpPlayerBar(); // 视频 pause 事件可能在退出后才送达
  assert.equal(app.timers.size, 0);
  assert.equal(app.frames.size, 0);
});

function makeLoader(env, signal, onProcessingError) {
  env.mpegts = {
    BaseLoader: class { destroy() {} },
    LoaderStatus: { kConnecting: 1, kBuffering: 2, kError: 3, kComplete: 4 },
    LoaderErrors: { HTTP_STATUS_CODE_INVALID: 'http', EARLY_EOF: 'eof', EXCEPTION: 'error' },
  };
  const Loader = env.flvLoaderFor(signal, onProcessingError);
  return new Loader({ getConfig: (url, range) => ({ url, headers: { Range: 'bytes=' + range.from + '-' } }) });
}

test('FLV 首包后停流，退出房间无需等待下一包即可断开 HTTP 请求', { timeout: 5000 }, async t => {
  let closed;
  const server = createServer((req, res) => {
    closed = once(res, 'close');
    res.write('FLV');
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { env, player, stopWatchRoom } = fixture();
  env.fetch = fetch;
  const engine = player.engineEvents = new AbortController();
  const loader = makeLoader(env, engine.signal);
  const first = Promise.withResolvers();
  const errors = [];
  loader.onDataArrival = first.resolve;
  loader.onError = type => { errors.push(type); first.reject(new Error(type)); };
  const reading = loader.open({ url: 'http://127.0.0.1:' + server.address().port }, { from: 0 });
  await first.promise;
  stopWatchRoom();
  await Promise.all([reading, closed]);
  assert.deepEqual(errors, []);
  assert.equal(getEventListeners(engine.signal, 'abort').length, 0);
});

test('FLV 保留区间请求、分块边界、偏移及正常结束通知', async () => {
  const { env } = fixture();
  const engine = new AbortController();
  const loader = makeLoader(env, engine.signal);
  const events = [];
  env.fetch = async (url, options) => {
    events.push(url, options.headers.Range);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 1, 2, 0).subarray(1, 3));
        controller.enqueue(Uint8Array.of(3));
        controller.close();
      },
    }), { status: 206, headers: { 'content-length': '3' } });
  };
  loader.onContentLengthKnown = length => events.push(length);
  loader.onDataArrival = (buffer, start, received) => events.push([...new Uint8Array(buffer), start, received]);
  loader.onComplete = (from, to) => events.push([from, to]);
  await loader.open({ url: '/mock.flv' }, { from: 8 });
  assert.deepEqual(events, ['/mock.flv', 'bytes=8-', 3, [1, 2, 8, 2], [3, 10, 3], [8, 10]]);
  assert.equal(getEventListeners(engine.signal, 'abort').length, 0);
});

test('FLV 区分 HTTP 错误和提前结束，错误响应立即中止', async () => {
  const { env } = fixture();
  const loader = makeLoader(env, new AbortController().signal);
  const errors = [];
  loader.onError = (type, info) => errors.push([type, info.code]);
  let request;
  env.fetch = async (_, { signal }) => {
    request = signal;
    return new Response(null, { status: 503 });
  };
  await loader.open({ url: '/mock.flv' }, { from: 0 });
  assert.equal(request.aborted, true);
  env.fetch = async () => new Response('FLV', { headers: { 'content-length': '8' } });
  await loader.open({ url: '/mock.flv' }, { from: 0 });
  assert.deepEqual(errors, [['http', 503], ['eof', -1]]);
});

test('FLV 重封装及收尾抛错时终止当前读取，不能误报为网络错误并再次分发坏数据', async () => {
  for (const stage of ['onDataArrival', 'onComplete']) {
    const { env } = fixture();
    const controller = new AbortController();
    const results = [];
    const loader = makeLoader(env, controller.signal, () => results.push('processing'));
    let request;
    env.fetch = async (_, { signal }) => {
      request = signal;
      return new Response('FLV');
    };
    loader[stage] = () => { throw new RangeError('模拟重封装超限'); };
    loader.onError = () => results.push('network');
    await loader.open({ url: '/mock.flv' }, { from: 0 });
    assert.deepEqual(results, ['processing']);
    assert.equal(request.aborted, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

test('FLV 读取流中断仍通知网络错误，保留原有自动恢复路径', async () => {
  const { env } = fixture();
  const errors = [];
  const loader = makeLoader(env, new AbortController().signal, () => errors.push('processing'));
  env.fetch = async () => new Response(new ReadableStream({
    start(c) { c.error(new TypeError('模拟网络中断')); },
  }));
  loader.onError = type => errors.push(type);
  await loader.open({ url: '/mock.flv' }, { from: 0 });
  assert.deepEqual(errors, ['error']);
});

test('降档请求在退出后完成时不能重新挂上 20 秒计时器', async () => {
  const { env, player, timers, stopWatchRoom } = fixture();
  let finish;
  env.loadWatchRoom = () => new Promise(resolve => { finish = resolve; });
  player.quality = '2';
  player.qualities = [{ id: '2', name: '高' }, { id: '1', name: '低' }];
  env.degradeQuality();
  stopWatchRoom();
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 0);
  assert.equal(player.degrading, false);
});

test('FLV 和 HLS 交替挂载 1000 次，退出后没有活动实例、监听或采样任务', async () => {
  const app = fixture();
  const { env, video, player } = app;
  let created = 0, destroyed = 0;
  class Engine {
    static Events = {};
    static isSupported() { return true; }
    constructor() { created++; }
    on() {}
    loadSource() {}
    attachMedia() {}
    attachMediaElement() {}
    load() {}
    pause() {}
    unload() {}
    detachMediaElement() {}
    destroy() { destroyed++; }
  }
  env.Hls = env.window.Hls = Engine;
  env.mpegts = env.window.mpegts = { BaseLoader: class {}, isSupported: () => true, Events: {}, createPlayer: () => new Engine() };
  for (let i = 0; i < 1000; i++) {
    app.startStallProbe();
    await app.playStream({ type: i % 2 ? 'flv' : 'hls', url: '/mock' });
    assert.equal(created - destroyed, 1);
    assert.equal(getEventListeners(video, 'playing').length, 1);
    assert.equal(app.frames.size, 1);
  }
  app.stopWatchRoom();
  assert.equal(created, 1000);
  assert.equal(destroyed, created);
  assert.equal(player.engineEvents, null);
  assert.equal(getEventListeners(video, 'playing').length, 0);
  assert.equal(app.timers.size, 0);
  assert.equal(app.frames.size, 0);
});

test('画质菜单只统计当前连续缓冲，播放点落在空档或已卸载时隐藏', () => {
  const { env, timers } = fixture();
  const node = env.document.querySelector('#bufferInfo');
  const ranges = { length: 2, start: i => [0, 20][i], end: i => [8, 32][i] };
  env.updateBufferInfo(ranges, 1.5);
  assert.equal(node.hidden, false);
  assert.equal(node.textContent, '已缓冲 6.5 秒');
  env.updateBufferInfo(ranges, 10);
  assert.equal(node.hidden, true);
  env.updateBufferInfo(ranges, 30);
  assert.equal(node.textContent, '已缓冲 2.0 秒');
  env.updateBufferInfo(null, 0);
  assert.equal(node.hidden, true);
  assert.equal(timers.size, 0);
});
