// 抖音弹幕影子窗口。
//
// 背景：抖音弹幕长轮询要 a_bogus 签名，签名是页面 JS 用 msToken + 一堆环境参数现算的，
// 跟登录态无关。与其把这套签名移植到服务端（易碎，改一次崩一次），
// 不如开一个隐藏窗口加载官方直播间页，让页面自己算、自己收，我们从旁把响应体复制一份。
//
// 房间信息接口为空时，允许复用该窗口刚收到的同房间播放信息。
const path = require('node:path');
const { ipcMain, BrowserWindow } = require('electron');

/** roomId -> { win, roomId, queue, timer } */
const shadowWindows = new Map();

/** 攒够 150ms 再发：一个 progress 事件可能只有几十字节，逐个打 HTTP 太浪费 */
const FLUSH_MS = 150;
/** 单次最多回灌 48 个分片，防止页面瞬间灌爆请求体 */
const MAX_FRAMES = 48;

let serverPort = null;

/** 本地服务端口由主进程注入，服务没起来时不接受任何影子窗口 */
function setServerPort(port) {
  serverPort = port || null;
}

function getShadows() {
  return shadowWindows;
}

const PLAYBACK_TTL = 30_000;
// 从官方页开始加载计算，避免服务端快速返回空正文时过早放弃；不另发请求。
const PAGE_LOAD_BUDGET = 10_000;
// 第 42 项实测页面结果 P95 约 2.3 秒，超过窗口则按原流程再请求一次。
const LIVE_WAIT_MS = 2400;
const RECENT_LIVE_TTL = 10_000;

function validPage(entry) {
  if (!entry || entry.win.isDestroyed()) return false;
  try {
    const u = new URL(entry.win.webContents.getURL());
    return u.origin === 'https://live.douyin.com' && u.pathname === '/' + entry.roomId;
  } catch { return false; }
}

// 页面消息不是可信输入。只保留指定档位、指定 CDN 的媒体地址。
function mediaMap(input) {
  const result = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
  for (const key of Object.keys(input).slice(0, 32)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(key) || Object.hasOwn(Object.prototype, key)) continue;
    const value = input?.[key];
    if (typeof value !== 'string' || value.length > 8192) continue;
    try {
      const u = new URL(value);
      if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port) continue;
      if (/(^|\.)(douyincdn\.com|douyinliving\.com|douyinvod\.com|volccdn\.com|zjcdn\.com)$/.test(u.hostname)) {
        result[key] = u.href;
      }
    } catch { /* 忽略无效地址 */ }
  }
  return result;
}

// 页面消息可能被伪造。图片只允许 HTTPS 公共图片 CDN，文本限制长度与控制字符。
function publicProfile(payload) {
  const fields = {};
  for (const key of ['anchor', 'title']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)) {
      fields[key] = value.trim();
    }
  }
  for (const key of ['avatar', 'cover', 'coverAlt']) {
    const value = payload[key];
    if (typeof value !== 'string' || value.length > 8192) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.port || url.username || url.password) continue;
      if (/(^|\.)(douyinpic\.com|douyincdn\.com|byteimg\.com|ibytedtos\.com|douyinstatic\.com)$/.test(url.hostname)) {
        fields[key] = url.href;
      }
    } catch { /* 丢弃无效图片 */ }
  }
  return fields;
}

function receivePlayback(event, payload) {
  const entry = shadowWindows.get(payload?.roomId);
  if (!entry || event.sender !== entry.win.webContents || event.senderFrame !== event.sender.mainFrame ||
      !validPage(entry) || entry.blocked) return;
  if (payload.blocked) {
    entry.blocked = true;
    entry.playback = null;
  } else if (payload.offline === true) {
    entry.playback = { offline: true };
    entry.receivedAt = Date.now();
  } else {
    const flv = mediaMap(payload.flv_pull_url);
    const hls = mediaMap(payload.hls_pull_url_map);
    const single = mediaMap({ single: payload.hls_pull_url }).single;
    if (!Object.keys(flv).length && !Object.keys(hls).length && !single) return;
    entry.playback = { flv_pull_url: flv, hls_pull_url_map: hls, ...publicProfile(payload) };
    if (single) entry.playback.hls_pull_url = single;
    entry.receivedAt = Date.now();
  }
  entry.wake?.();
  notifyPlayback(entry);
}

function notifyPlayback(entry) {
  for (const wake of entry.listeners || []) wake();
}

// 从开始加载计时，与原退避重叠。已有状态、旧页面和时钟回拨都不延长等待。
function liveWaitMs(roomId) {
  const entry = shadowWindows.get(roomId);
  if (!entry || entry.playback || entry.blocked) return 0;
  const elapsed = Date.now() - entry.openedAt;
  return elapsed >= 0 ? Math.max(0, LIVE_WAIT_MS - elapsed) : 0;
}

// 旧的 30 秒缓存仍按原流程处理。
function recentLive(roomId) {
  const entry = shadowWindows.get(roomId);
  if (playbackState(roomId) !== true) return null;
  const age = Date.now() - entry.receivedAt;
  return age >= 0 && age < RECENT_LIVE_TTL ? entry.playback : null;
}

function watchLive(roomId, wake) {
  const entry = shadowWindows.get(roomId);
  if (!entry) return;
  const generation = entry.generation;
  const listener = () => {
    if (entry.blocked || entry.generation !== generation || shadowWindows.get(roomId) !== entry || recentLive(roomId)) {
      entry.listeners.delete(listener);
      wake();
    }
  };
  entry.listeners ??= new Set();
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

function playbackSession(roomId) {
  return shadowWindows.get(roomId)?.generation;
}

// 在服务端捕获页面代次前刷新。只操作已有同房间窗口，受限时保持原状。
function preparePlayback(roomId, fresh) {
  const entry = shadowWindows.get(roomId);
  if (!entry || entry.blocked || !validPage(entry)) return;
  if (!entry.playback) {
    if (Date.now() - entry.openedAt >= PLAYBACK_TTL) recoverShadow(roomId);
    return;
  }
  if (!fresh && Date.now() - entry.receivedAt < PLAYBACK_TTL) return;
  // 冷却期间也不能回退到刚刚失败的签名。
  entry.playback = null;
  recoverShadow(roomId);
}

function playbackState(roomId) {
  const entry = shadowWindows.get(roomId);
  if (!entry?.playback || entry.blocked || !validPage(entry) || Date.now() - entry.receivedAt > PLAYBACK_TTL) return null;
  return !entry.playback.offline;
}

function isBlocked(roomId) {
  return shadowWindows.get(roomId)?.blocked === true;
}

async function getPlayback(roomId) {
  const entry = shadowWindows.get(roomId);
  if (!entry) return null;
  // 页面可能仍在加载。并发调用共享同一次等待，退出或切台时立刻结束。
  if (!entry.blocked && !entry.playback) {
    entry.pending ??= new Promise(resolve => {
      const elapsed = Math.max(0, Date.now() - entry.openedAt);
      const timeout = setTimeout(() => entry.wake(), Math.max(3500, PAGE_LOAD_BUDGET - elapsed));
      entry.wake = () => { clearTimeout(timeout); entry.wake = null; entry.pending = null; resolve(); };
    });
    await entry.pending;
  }
  if (shadowWindows.get(roomId) !== entry || !validPage(entry)) return null;
  if (entry.blocked) return { blocked: true };
  return Date.now() - entry.receivedAt <= PLAYBACK_TTL ? entry.playback : null;
}

function release(entry) {
  clearTimeout(entry.timer);
  entry.wake?.();
  entry.playback = null;
  if (shadowWindows.get(entry.roomId) === entry) shadowWindows.delete(entry.roomId);
  notifyPlayback(entry);
}

function openShadow(roomId) {
  const key = String(roomId || '');
  if (!/^\d{1,20}$/.test(key)) return { ok: false, error: '无效房间号' };
  if (!serverPort) return { ok: false, error: '本地服务还没就绪' };

  const existing = shadowWindows.get(key);
  if (existing && !existing.win.isDestroyed()) return { ok: true, reused: true };

  const win = new BrowserWindow({
    show: false,
    width: 960,
    height: 620,
    webPreferences: {
      // 和登录窗口共用分区，页面能拿到登录态，弹幕里的用户名才是全的
      partition: 'persist:douyin',
      // 辅助页只提供同房取流信息和弹幕，不需要解码图片。
      images: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 隐藏窗口默认会被节流，长轮询过一会儿就断了，必须显式关掉
      backgroundThrottling: false,
      // 静音只阻止输出，隐藏页的 Web Audio 仍会反复唤醒音频线程。
      // 仅此辅助窗口要求用户激活后才能自动播放，保留弹幕轮询。
      autoplayPolicy: 'document-user-activation-required',
      preload: path.join(__dirname, 'shadow-preload.cjs'),
      additionalArguments: [`--livehub-room=${key}`],
    },
  });
  win.webContents.setAudioMuted(true);
  // 保留布局与脚本定时器，但不合成不可见的直播页面和礼物动画。
  win.webContents.on('dom-ready', () => {
    win.webContents.insertCSS(':root { opacity: 0 !important; }').catch(() => {});
  });

  const entry = { win, generation: Symbol(), roomId: key, openedAt: Date.now(), queue: [], timer: null };
  shadowWindows.set(key, entry);

  win.webContents.on('did-fail-load', (_event, code) => {
    console.error('[danmaku] 抖音影子窗口加载失败', code);
  });
  win.webContents.on('did-start-navigation', ({ url, isSameDocument, isMainFrame }) => {
    if (!isMainFrame || isSameDocument) return;
    if (entry.navigated) entry.generation = Symbol();
    entry.navigated = true;
    entry.playback = null;
    if (url && /\/(?:captcha|verify|passport)(?:[/?]|$)/i.test(url)) {
      entry.blocked = true;
      entry.wake?.();
    }
    notifyPlayback(entry);
  });
  win.on('closed', () => release(entry));

  win.loadURL(`https://live.douyin.com/${key}`).catch(() => {
    console.error('[danmaku] 抖音影子窗口打开失败');
  });
  return { ok: true };
}

// 网络恢复时旧窗口仍在，但页面的长连接可能已经退出。只重载当前未受限的窗口。
function recoverShadow(roomId) {
  const entry = shadowWindows.get(String(roomId));
  if (!entry || entry.blocked || entry.win.isDestroyed()) return false;
  if (entry.recovering || (entry.recoveredAt && Date.now() - entry.recoveredAt < 5000)) return false;
  entry.generation = Symbol();
  entry.navigated = false;
  entry.recovering = true;
  entry.recoveredAt = Date.now();
  entry.openedAt = entry.recoveredAt;
  clearTimeout(entry.timer);
  entry.timer = null;
  entry.queue.length = 0;
  entry.wake?.();
  notifyPlayback(entry);
  entry.pending = null;
  entry.playback = null;
  entry.win.loadURL(`https://live.douyin.com/${entry.roomId}`)
    .catch(() => {}).finally(() => { entry.recovering = false; });
  return true;
}

function closeShadow(roomId) {
  const key = String(roomId || '');
  const entry = shadowWindows.get(key);
  if (!entry) return { ok: true };
  release(entry);
  if (!entry.win.isDestroyed()) entry.win.destroy();
  return { ok: true };
}

function closeAllShadows() {
  for (const entry of shadowWindows.values()) {
    release(entry);
    if (!entry.win.isDestroyed()) entry.win.destroy();
  }
  shadowWindows.clear();
}

/** preload 抄送来的一个分片（base64） */
function queueChunk(roomId, b64) {
  const entry = shadowWindows.get(String(roomId));
  if (!entry || !serverPort || !b64) return;
  entry.queue.push(b64);
  // 万一页面一次推太多，丢最早的，别让内存堆起来
  if (entry.queue.length > MAX_FRAMES * 4) {
    entry.queue.splice(0, entry.queue.length - MAX_FRAMES * 4);
  }
  if (entry.timer) return;
  entry.timer = setTimeout(() => flushChunks(entry), FLUSH_MS);
}

async function flushChunks(entry) {
  entry.timer = null;
  const frames = entry.queue.splice(0, MAX_FRAMES);
  if (!frames.length) return;
  // 还有剩余就接着排下一次，避免单帧过大把队列饿死
  if (entry.queue.length) entry.timer = setTimeout(() => flushChunks(entry), FLUSH_MS);
  if (!serverPort) return;
  try {
    await fetch(`http://127.0.0.1:${serverPort}/api/danmaku/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'douyin', room: entry.roomId, frames }),
    });
  } catch {
    /* 服务重启的瞬间会失败，下一批自然就恢复了 */
  }
}

function acceptsChat(event, roomId) {
  const entry = shadowWindows.get(roomId);
  return validPage(entry) && !entry.blocked && event.sender === entry.win.webContents &&
    event.senderFrame === event.sender.mainFrame;
}

function registerShadowIpc(onPush) {
  ipcMain.on('livehub:danmaku-push', (event, payload) => {
    if (!acceptsChat(event, payload?.roomId) || !(payload.data instanceof ArrayBuffer) ||
        payload.data.byteLength > 512 * 1024) return;
    onPush?.(payload.roomId, Buffer.from(payload.data));
  });
  ipcMain.on('livehub:shadow-playback', receivePlayback);
  ipcMain.handle('livehub:danmaku-open', (_event, roomId) => openShadow(roomId));
  ipcMain.handle('livehub:danmaku-recover', (_event, roomId) => recoverShadow(roomId));
  ipcMain.handle('livehub:danmaku-close', (_event, roomId) => closeShadow(roomId));
  ipcMain.on('livehub:danmaku-chunk', (event, payload) => {
    if (!acceptsChat(event, payload?.roomId) || !payload.b64) return;
    queueChunk(payload.roomId, payload.b64);
  });
}

module.exports = {
  setServerPort,
  getShadows,
  getPlayback,
  liveWaitMs,
  recentLive,
  watchLive,
  preparePlayback,
  playbackSession,
  playbackState,
  isBlocked,
  openShadow,
  closeShadow,
  recoverShadow,
  closeAllShadows,
  queueChunk,
  registerShadowIpc,
};
