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
    require: name => name === 'electron' ? electron : {},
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
    async fetch(body) {
      w.body = JSON.stringify(body);
      await w.fetch(endpoint);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('抖音窗口只提取官方同房间的播放档位，不携带房间资料，兼容 XHR 和 fetch', async () => {
  const f = page();
  const live = { status: 2, title: 'private-marker', stream_url: stream };
  const reply = room => ({ data: { data: [room], user: { nickname: 'private-marker' } } });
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
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), { roomId: '42', ...stream });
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

function desktop() {
  const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {}, setAudioMuted() {}, getURL: () => this.url,
    });
    async loadURL(url) { this.url = url; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const module = {};
  runInNewContext(source('shadow.cjs'), {
    module, __dirname: '.', URL, Date, setTimeout, clearTimeout,
    require: name => name === 'electron' ? { ipcMain, BrowserWindow } : { join },
  });
  const shadow = module.exports;
  shadow.setServerPort(1);
  shadow.registerShadowIpc();
  shadow.openShadow('42');
  const entry = shadow.getShadows().get('42');
  const sender = entry.win.webContents;
  const emit = (payload, event = {}) => ipcMain.emit('livehub:shadow-playback',
    { sender, senderFrame: sender.mainFrame, ...event }, { roomId: '42', ...payload });
  return { shadow, entry, emit };
}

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
