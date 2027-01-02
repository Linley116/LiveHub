import douyinMedia from '../server/lib/douyin-media.cjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const dir = mkdtempSync(join(tmpdir(), 'livehub-shadow-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
const source = file => readFileSync(new URL('../desktop/' + file, import.meta.url), 'utf8');
const origin = 'https://live.douyin.com';
const endpoint = origin + '/webcast/room/web/enter/?web_rid=42';
const flv = 'https://sample.douyincdn.com/mock.flv';
const hls = 'https://sample.douyincdn.com/mock.m3u8';
const stream = { flv_pull_url: { HD1: flv }, hls_pull_url_map: { HD1: hls } };

// 使用真实 preload，只有页面和 Electron 通道是模拟的。
function page() {
  const sent = [];
  const w = { location: new URL(origin + '/42'), URL, TextDecoder, ArrayBuffer };
  const document = { title: '', querySelector: () => null };
  w.window = w;
  let receive;
  w.addEventListener = (_, handler) => { receive = handler; };
  w.postMessage = data => receive({ source: w, origin, data });
  w.XMLHttpRequest = class extends EventTarget {
    open(method, url) { this.responseURL = url; }
    send() { this.dispatchEvent(new Event('load')); }
  };
  w.fetch = async url => ({ url, status: 200, clone: () => ({ text: async () => w.body }) });
  const electron = {
    ipcRenderer: { send: (channel, payload) => sent.push({ channel, payload }) },
    webFrame: { executeJavaScript: async code => runInNewContext(code, w) },
  };
  runInNewContext(source('shadow-preload.cjs'), {
    window: w, document, process: { argv: ['--livehub-room=42'] },
    require: name => name === 'electron' ? electron : name.endsWith('douyin-media.cjs') ? douyinMedia : {},
  });
  return {
    sent,
    document,
    xhr(url, response, status = 200) {
      const x = new w.XMLHttpRequest();
      x.open('GET', url);
      x.status = status;
      x.response = JSON.stringify(response);
      x.send();
    },
    delayed: body => { w.body = body; return w.fetch(endpoint); },
    async fetch(body) {
      w.body = JSON.stringify(body);
      await w.fetch(endpoint);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('抖音窗口只提取官方同房间的播放档位与公开资料，兼容 XHR 和 fetch', async () => {
  const f = page();
  const live = { status: 2, title: '模拟标题', stream_url: stream, cover: { url_list: ['https://img.douyinpic.com/c', 'https://img.douyinpic.com/b'] } };
  const reply = room => ({ data: { data: [room], user: { nickname: '模拟主播', uid: 'private-marker', avatar_thumb: { url_list: ['https://img.byteimg.com/a'] } } } });
  f.xhr(endpoint.replace('42', '43'), reply(live));
  f.xhr(endpoint.replace(origin, 'https://example.invalid'), reply(live));
  f.xhr(endpoint, reply({ ...live, web_rid: '43' }));
  f.xhr(endpoint, reply({ ...live, status: 4 }));
  assert.equal(f.sent.length, 0);
  f.xhr(endpoint, reply(live));
  await f.fetch(reply({ ...live, web_rid: '42' }));
  assert.equal(f.sent.length, 2);
  for (const { channel, payload } of f.sent) {
    assert.equal(channel, 'livehub:shadow-playback');
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), {
      roomId: '42', ...stream, title: '模拟标题', anchor: '模拟主播',
      cover: 'https://img.douyinpic.com/c', coverAlt: 'https://img.douyinpic.com/b', avatar: 'https://img.byteimg.com/a',
    });
  }
  f.xhr(endpoint, {}, 429);
  await f.fetch({ status_msg: '安全验证' });
  f.document.title = '安全验证';
  await f.fetch(reply(live));
  for (const { payload } of f.sent.slice(2)) {
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), { roomId: '42', blocked: true });
  }
  assert.equal(f.sent.length, 5);
});

function desktop(onPush, clock = {}) {
  const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
    }
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {}, setAudioMuted() {}, getURL: () => this.url,
    });
    async loadURL(url) { this.url = url; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const module = {};
  runInNewContext(source('shadow.cjs'), {
    module, __dirname: '.', URL, Date, setTimeout, clearTimeout, ArrayBuffer, Buffer, ...clock,
    require: name => name === 'electron' ? { ipcMain, BrowserWindow } : { join },
  });
  const shadow = module.exports;
  shadow.setServerPort(1);
  shadow.registerShadowIpc(onPush);
  shadow.openShadow('42');
  const entry = shadow.getShadows().get('42');
  const sender = entry.win.webContents;
  const emit = (payload, event = {}) => ipcMain.emit('livehub:shadow-playback',
    { sender, senderFrame: sender.mainFrame, ...event }, { roomId: '42', ...payload });
  const push = (data, event = {}) => ipcMain.emit('livehub:danmaku-push',
    { sender, senderFrame: sender.mainFrame, ...event }, { roomId: '42', data });
  return { shadow, entry, emit, push };
}

test('抖音隐藏窗口限制自动播放，同时保留弹幕轮询', () => {
  const { entry, shadow } = desktop();
  const { show, webPreferences } = entry.win.options;
  assert.equal(show, false);
  assert.equal(webPreferences.autoplayPolicy, 'document-user-activation-required');
  assert.equal(webPreferences.backgroundThrottling, false);
  assert.equal(webPreferences.images, false);
  let css;
  entry.win.webContents.insertCSS = async text => { css = text; };
  entry.win.webContents.emit('dom-ready');
  assert.match(css, /opacity: 0/);
  shadow.closeAllShadows();
});

test('抖音主进程校验窗口、主框架、房间、CDN、有效期，拒绝迟到响应', async () => {
  const { shadow, entry, emit } = desktop();
  emit(stream, { senderFrame: {} });
  emit(stream, { sender: {} });
  emit({ ...stream, roomId: '43' });
  entry.win.url = origin + '/43';
  emit(stream);
  entry.win.url = origin + '/42';
  emit({ flv_pull_url: { HD1: 'https://douyincdn.com.invalid/live', SD1: 'http://127.0.0.1/live' } });
  assert.equal(entry.playback, undefined);
  const pending = shadow.getPlayback('42');
  emit({ ...stream, flv_pull_url: { HD1: flv, other: 'private-marker' } });
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), stream);
  entry.receivedAt -= 31_000;
  assert.equal(await shadow.getPlayback('42'), null);
  emit({ blocked: true });
  emit(stream);
  assert.equal(shadow.isBlocked('42'), true);
  assert.equal((await shadow.getPlayback('42')).blocked, true);
  shadow.closeShadow('42');
  shadow.openShadow('42');
  emit(stream);
  const next = shadow.getShadows().get('42');
  assert.equal(next.playback, undefined);
  const waits = [shadow.getPlayback('42'), shadow.getPlayback('42')];
  shadow.closeAllShadows();
  assert.deepEqual(await Promise.all(waits), [null, null]);
  assert.equal(shadow.getShadows().size, 0);
});

test('仅桌面端持续空响应可使用当前窗口，关闭后不命中旧地址，验证和限流不能回退', async t => {
  const { startServer } = await import('../server/index.js');
  const { PLATFORMS } = await import('../server/resolvers/index.js');
  const { shadow, emit } = desktop();
  emit(stream);
  const desktopServer = await startServer({ port: 0, douyinShadow: shadow });
  const webServer = await startServer({ port: 0 });
  t.after(() => {
    shadow.closeAllShadows();
    desktopServer.server.close();
    webServer.server.close();
  });
  let code = 'DOUYIN_EMPTY_RESPONSE';
  t.mock.method(PLATFORMS.douyin, 'resolve', async () => {
    throw Object.assign(new Error('模拟错误'), { code, retryable: false });
  });
  const open = async ({ port } = desktopServer) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/resolve?platform=douyin&room=42`);
    return response.json();
  };
  assert.equal((await open(webServer)).code, code);
  const room = await open();
  assert.equal(room.qualityMode, 'local');
  assert.equal(room.live, true);
  assert.deepEqual(room.streams.map(s => s.type), ['flv', 'hls']);
  assert.ok(room.streams.every(s => s.url.startsWith('/api/proxy?')));
  for (code of ['DOUYIN_VERIFICATION', 'DOUYIN_RATE_LIMIT', 'DOUYIN_NO_STREAM']) {
    assert.equal((await open()).code, code);
  }
  code = 'DOUYIN_EMPTY_RESPONSE';
  emit({ blocked: true });
  assert.equal((await open()).code, 'DOUYIN_ACCESS_DENIED');
  shadow.closeShadow('42');
  assert.equal((await open()).code, code);
});

test('桌面补全只接收同房间公开资料，拒绝异常文本、非 CDN 图片和额外字段', async () => {
  const { shadow, emit } = desktop();
  emit({ ...stream, anchor: 'x'.repeat(257), title: 'a\nb', avatar: 'https://127.0.0.1/a',
    cover: 'https://douyinpic.com.invalid/c', token: 'private-marker' });
  assert.deepEqual(JSON.parse(JSON.stringify(await shadow.getPlayback('42'))), stream);
  shadow.closeAllShadows();
});

test('重复导入会重查，空响应取流与资料分别记状态，补全后保留旧图和用户设置', async t => {
  const { startServer } = await import('../server/index.js');
  const { PLATFORMS } = await import('../server/resolvers/index.js');
  const store = await import('../server/store.js');
  const { shadow, emit } = desktop();
  const { server, port } = await startServer({ port: 0, douyinShadow: shadow });
  t.after(() => { shadow.closeAllShadows(); server.close(); });
  let count = 0;
  let profile;
  t.mock.method(PLATFORMS.douyin, 'resolve', async (_, opts) => {
    if (opts.metadataOnly) count++;
    if (profile) return profile;
    throw Object.assign(new Error('模拟空正文'), { code: 'DOUYIN_EMPTY_RESPONSE' });
  });
  const api = async (path, options) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + path, options);
    assert.equal(res.status, 200);
    return res.json();
  };
  const add = () => api('rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'douyin 42' }) });
  const resolve = () => api('resolve?platform=douyin&room=42');
  const first = await add();
  assert.equal(first.pending, true);
  await store.updateRoom(first.key, { pinned: true, customTitle: '本地备注' });
  emit(stream);
  assert.equal((await resolve()).live, true);
  assert.ok((await store.getRoom(first.key)).lastError);
  const again = await add();
  assert.equal(again.added, false);
  assert.equal(again.pending, true);
  assert.equal(count, 2);
  const info = { anchor: '模拟主播', title: '模拟直播', avatar: 'https://img.byteimg.com/a', cover: 'https://img.douyinpic.com/c', coverAlt: 'https://img.douyinpic.com/b' };
  emit({ ...stream, ...info, account: 'private-marker' });
  const result = await resolve();
  assert.match(result.avatar, /^\/api\/proxy\?/);
  assert.match(result.cover, /&backup=1$/);
  assert.match(result.coverAlt, /^\/api\/proxy\?/);
  const saved = await store.getRoom(first.key);
  for (const [key, value] of Object.entries(info)) assert.equal(saved[key], value);
  assert.equal(saved.lastError, '');
  assert.ok(!JSON.stringify(saved).includes('private-marker'));
  assert.ok(!JSON.stringify(saved).includes(flv));
  profile = { platform: 'douyin', roomId: '42', anchor: '新昵称', live: true };
  const updated = await add();
  assert.equal(updated.pending, false);
  assert.equal(updated.anchor, '新昵称');
  assert.equal(updated.avatar, result.avatar);
  assert.equal(updated.pinned, true);
  assert.equal(updated.customTitle, '本地备注');
  assert.equal((await api('rooms')).length, 1);
});

test('实时推送只接收当前房间的主框架，拒绝超大帧、风控后及关窗后的消息', () => {
  let count = 0;
  const { shadow, entry, emit, push } = desktop(() => count++);
  const data = new ArrayBuffer(4);
  push(data, { senderFrame: {} });
  push(data, { sender: {} });
  push(new ArrayBuffer(512 * 1024 + 1));
  entry.win.url = origin + '/43';
  push(data);
  entry.win.url = origin + '/42';
  assert.equal(count, 0);
  push(data);
  assert.equal(count, 1);
  emit({ blocked: true });
  push(data);
  shadow.closeAllShadows();
  push(data);
  assert.equal(count, 1);
});

test('网络恢复只重载一次当前抖音窗口，清除旧帧，切台关闭或遇到访问限制后不重载', async () => {
  const { shadow, entry, emit } = desktop();
  let loads = 0;
  entry.win.loadURL = async () => { loads++; };
  emit(stream);
  shadow.queueChunk('42', 'mock');
  assert.equal(shadow.recoverShadow('43'), false);
  assert.equal(shadow.recoverShadow('42'), true);
  assert.equal(entry.queue.length, 0);
  assert.equal(entry.timer, null);
  assert.equal(entry.playback, null);
  assert.equal(shadow.recoverShadow('42'), false);
  await new Promise(resolve => setImmediate(resolve));
  entry.recoveredAt = 0;
  emit({ blocked: true });
  assert.equal(shadow.recoverShadow('42'), false);
  shadow.closeAllShadows();
  assert.equal(shadow.recoverShadow('42'), false);
  assert.equal(loads, 1);
});

test('抖音下播页只认同房间主记录，推荐流不得冒充主播', async () => {
  const { fromDesktopPlayback } = await import('../server/resolvers/douyin.js');
  const f = page();
  const reply = { status_code: 0, data: { data: [{ status: 4 }],
    similar_rooms: [{ web_rid: '43', room: { status: 2, stream_url: stream } }] } };
  f.xhr(endpoint, { ...reply, status_code: 1 });
  f.xhr(endpoint, { data: { data: [{ status: 4, web_rid: '43' }] } });
  f.xhr(endpoint, { data: { data: [] } });
  assert.equal(f.sent.length, 0);
  f.xhr(endpoint, reply);
  assert.deepEqual(JSON.parse(JSON.stringify(f.sent[0].payload)), { roomId: '42', offline: true });
  const { shadow, emit } = desktop();
  try {
    const pending = fromDesktopPlayback(shadow, '42');
    emit(f.sent[0].payload);
    assert.deepEqual(await pending, { platform: 'douyin', roomId: '42', live: false, streams: [], online: 0 });
    emit(stream);
    assert.equal((await fromDesktopPlayback(shadow, '42')).live, true);
    emit({ blocked: true, offline: true });
    await assert.rejects(fromDesktopPlayback(shadow, '42'), { code: 'DOUYIN_ACCESS_DENIED' });
  } finally { shadow.closeAllShadows(); }
});

test('抖音慢加载共享有界等待，超时后新请求可再次等待，退出取消计时', async () => {
  let now = 1000;
  let timer;
  const { shadow, emit } = desktop(null, {
    Date: { now: () => now },
    setTimeout(fn, ms) { timer = { fn, ms }; return timer; },
    clearTimeout(id) { if (timer === id) timer = null; },
  });
  now += 2000;
  const first = shadow.getPlayback('42');
  const original = timer;
  const second = shadow.getPlayback('42');
  assert.equal(timer, original);
  assert.equal(timer.ms, 8000);
  now += 8000;
  timer.fn();
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  const next = shadow.getPlayback('42');
  assert.equal(timer.ms, 3500);
  emit(stream);
  assert.ok((await next).flv_pull_url);
  assert.equal(timer, null);
  shadow.closeAllShadows();
  shadow.openShadow('42');
  const pending = shadow.getPlayback('42');
  shadow.closeAllShadows();
  assert.equal(await pending, null);
  assert.equal(timer, null);
});

test('同一官方页面较早发出的 fetch 晚于 XHR 完成，不得覆盖新状态', async () => {
  const f = page();
  const gate = Promise.withResolvers();
  await f.delayed(gate.promise);
  f.xhr(endpoint, { data: { data: [{ status: 4 }] } });
  gate.resolve(JSON.stringify({ data: { data: [{ status: 2, stream_url: stream }] } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].payload.offline, true);
});

test('桌面 SDK 与直接接口共用解析规则，未知档位仍受主进程 CDN 校验', async () => {
  const f = page();
  const { shadow, emit } = desktop();
  try {
    const stream_data = JSON.stringify({ data: {
      future: { main: { flv, hls, secret: 'private-marker' } },
      other: { main: { flv: 'https://example.invalid/live' } },
    } });
    f.xhr(endpoint, { data: { data: [{ status: 2, stream_url: { live_core_sdk_data: { pull_data: { stream_data } } } }] } });
    assert.equal(f.sent.length, 1);
    assert.ok(!JSON.stringify(f.sent).includes('private-marker'));
    emit(f.sent[0].payload);
    const { fromDesktopPlayback } = await import('../server/resolvers/douyin.js');
    const data = await fromDesktopPlayback(shadow, '42');
    assert.deepEqual(data.streams.map(s => [s.quality, s.type]), [['future', 'flv'], ['future', 'hls']]);
    f.xhr(endpoint, { data: { data: [{ status: 2, stream_url: { hls_pull_url: hls } }] } });
    emit(f.sent[1].payload);
    assert.deepEqual((await fromDesktopPlayback(shadow, '42')).streams.map(s => s.type), ['hls']);
  } finally { shadow.closeAllShadows(); }
});

test('抖音到期和强制重试都不能复用旧地址，冷却期、受限和退出不重复打开', async () => {
  const { shadow, entry, emit } = desktop();
  let loads = 0;
  entry.win.loadURL = async () => { loads++; };
  emit(stream);
  shadow.preparePlayback('42', false);
  assert.equal(loads, 0);
  entry.receivedAt -= 31_000;
  shadow.preparePlayback('42', false);
  assert.equal(loads, 1);
  assert.equal(entry.playback, null);
  await new Promise(resolve => setImmediate(resolve));
  emit(stream);
  shadow.preparePlayback('42', true);
  assert.equal(entry.playback, null);
  assert.equal(loads, 1);
  entry.recoveredAt = 0;
  emit(stream);
  shadow.preparePlayback('42', true);
  assert.equal(loads, 2);
  assert.equal(entry.playback, null);
  emit({ blocked: true });
  shadow.preparePlayback('42', true);
  shadow.closeAllShadows();
  shadow.preparePlayback('42', true);
  assert.equal(loads, 2);
});

test('桌面手动重连只采纳重载后的同房间地址，页面代次在解析前确定', async t => {
  const { startServer } = await import('../server/index.js');
  const { PLATFORMS } = await import('../server/resolvers/index.js');
  const { shadow, entry, emit } = desktop();
  const { server, port } = await startServer({ port: 0, douyinShadow: shadow });
  t.after(() => { shadow.closeAllShadows(); server.close(); });
  t.mock.method(PLATFORMS.douyin, 'resolve', async () => {
    throw Object.assign(new Error('模拟空正文'), { code: 'DOUYIN_EMPTY_RESPONSE', retryable: false });
  });
  emit(stream);
  const updated = flv.replace('mock', 'renewed');
  let loads = 0;
  entry.win.loadURL = async () => {
    loads++;
    setImmediate(() => emit({ flv_pull_url: { HD1: updated } }));
  };
  const result = await (await fetch('http://127.0.0.1:' + port + '/api/resolve?platform=douyin&room=42&fresh=1')).json();
  assert.equal(loads, 1);
  assert.equal(result.streams.length, 1);
  assert.equal(new URL(result.streams[0].url, origin).searchParams.get('u'), updated);
});

test('桌面快速取流只接受当前页面新鲜在播状态，拒绝旧缓存、跨房和下播', () => {
  const { shadow, entry, emit } = desktop();
  emit(stream);
  assert.equal(shadow.recentLive('42').flv_pull_url.HD1, flv);
  assert.equal(shadow.recentLive('43'), null);
  entry.receivedAt -= 11_000;
  assert.equal(shadow.playbackState('42'), true);
  assert.equal(shadow.recentLive('42'), null);
  emit(stream);
  entry.win.url = origin + '/43';
  assert.equal(shadow.recentLive('42'), null);
  entry.win.url = origin + '/42';
  emit({ offline: true });
  assert.equal(shadow.recentLive('42'), null);
  emit(stream);
  assert.ok(shadow.recentLive('42'));
  emit({ blocked: true });
  assert.equal(shadow.recentLive('42'), null);
  shadow.closeAllShadows();
});

test('退避监听只因可用直播、受限或会话失效唤醒，清理后不会再通知', () => {
  for (const reason of ['live', 'restricted', 'close', 'reload']) {
    const { shadow, entry, emit } = desktop();
    let count = 0;
    const off = shadow.watchLive('42', () => { count++; });
    emit({ offline: true });
    emit({ roomId: '43', ...stream });
    assert.equal(count, 0);
    if (reason === 'live') emit(stream);
    if (reason === 'restricted') emit({ blocked: true });
    if (reason === 'close') shadow.closeShadow('42');
    if (reason === 'reload') shadow.recoverShadow('42');
    assert.equal(count, 1);
    off();
    assert.equal(entry.listeners.size, 0);
    shadow.closeAllShadows();
    assert.equal(count, 1);
  }
});

test('桌面页面不把数组或布尔值当成在播状态或成功码，也不读取推荐流', () => {
  const f = page();
  const room = { status: 2, stream_url: stream };
  f.xhr(endpoint, { data: { data: [{ ...room, web_rid: ['42'] }] } });
  f.xhr(endpoint, { data: { data: { 0: room } } });
  f.xhr(endpoint, { status_code: false, data: { data: [room] } });
  f.xhr(endpoint, { data: { data: [{ ...room, status: [2] }] } });
  f.xhr(endpoint, { data: { data: [{ status: 4 }], similar_rooms: [room] } });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].payload.offline, true);
  assert.equal(f.sent[0].payload.flv_pull_url, undefined);
});

for (const [action, code] of [
  ['开播', null], ['关闭', 'ROOM_CHANGED'], ['重载', 'ROOM_CHANGED'],
  ['限制', 'DOUYIN_ACCESS_DENIED'], ['退出账号', 'SESSION_CHANGED'],
]) {
  test('首次空白后等待页面期间' + action + '，本轮最多一次进房请求且释放监听', { timeout: 3000 }, async t => {
    const { resolveCached } = await import('../server/room-service.js');
    const { invalidateSession } = await import('../server/lib/session.js');
    const { shadow, entry, emit } = desktop();
    t.after(() => shadow.closeAllShadows());
    const started = Promise.withResolvers();
    const watch = shadow.watchLive;
    shadow.watchLive = (...args) => {
      const off = watch(...args);
      started.resolve();
      return off;
    };
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async url => {
      if (new URL(url).pathname.includes('/webcast/')) requests++;
      return new Response('');
    });
    const pending = resolveCached('douyin', '42', {}, false, shadow, {});
    await started.promise;
    if (action === '关闭') shadow.closeShadow('42');
    if (action === '重载') shadow.recoverShadow('42');
    if (action === '限制') emit({ blocked: true });
    if (action === '退出账号') invalidateSession('douyin');
    emit(stream);
    if (code) await assert.rejects(pending, { code });
    else {
      const data = await pending;
      assert.equal(data.roomId, '42');
      assert.equal(data.streams[0].url, flv);
    }
    assert.equal(requests, 1);
    assert.equal(entry.listeners.size, 0);
  });
}

test('页面预算从开窗计算，超时、页面已有状态和时钟回拨不延长退避', () => {
  let now = 10000;
  const { shadow, entry, emit } = desktop(null, { Date: { now: () => now } });
  assert.equal(shadow.liveWaitMs('42'), 2400);
  now += 400;
  assert.equal(shadow.liveWaitMs('42'), 2000);
  now += 2000;
  assert.equal(shadow.liveWaitMs('42'), 0);
  now = entry.openedAt - 1;
  assert.equal(shadow.liveWaitMs('42'), 0);
  now = entry.openedAt + 1;
  emit({ offline: true });
  assert.equal(shadow.liveWaitMs('42'), 0);
  shadow.closeAllShadows();
  assert.equal(shadow.liveWaitMs('42'), 0);
});

test('接口空白后页面没有出流，只等一次剩余窗口，随后重试仍能确认下播', async t => {
  const { resolveCached } = await import('../server/room-service.js');
  const { shadow, entry } = desktop();
  t.after(() => shadow.closeAllShadows());
  let enters = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.includes('/webcast/') && ++enters === 2) {
      return Response.json({ data: { data: [{ web_rid: '42', status: 4 }] } });
    }
    return new Response('');
  });
  const waits = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    waits.push(delay);
    queueMicrotask(fn);
  });
  shadow.liveWaitMs = () => 2100;
  const result = await resolveCached('douyin', '42', {}, false, shadow, {});
  assert.equal(result.live, false);
  assert.deepEqual(waits, [2100]);
  assert.equal(enters, 2);
  assert.equal(entry.listeners.size, 0);
});

test('同房间官方页面允许 douyinliving 视频，过滤相似域名', async () => {
  const { shadow, emit } = desktop();
  const url = 'http://sample.douyinliving.com/live.flv';
  emit({ flv_pull_url: { HD1: url, SD1: 'https://douyinliving.com.invalid/live' } });
  const result = await shadow.getPlayback('42');
  assert.deepEqual({ ...result.flv_pull_url }, { HD1: url });
  shadow.closeAllShadows();
});
