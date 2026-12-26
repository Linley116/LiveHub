// LiveHub 服务端：聚合四个平台的直播解析 + 流代理 + 关注列表存储
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { PLATFORMS, parseInput, resolveRoom } from './resolvers/index.js';
import { checkDesktopAccess, fromDesktopPlayback } from './resolvers/douyin.js';
import { sessionSignal, onSessionChange, inSession } from './lib/session.js';
import * as accounts from './accounts.js';
import { proxyHandler, proxyURL } from './proxy.js';
import { addRoom, getRoom, listRooms, removeRoom, reorderRooms, roomKey, updateRoom, updateRooms } from './store.js';
import { listPrefs, patchPrefs } from './prefs.js';
import { exportDiagnostics, sanitizeFirstFrame } from './diagnostics.js';
import { BACKLOG_MAX, DANMAKU_MAX_LENGTH, findEcho, getDanmakuStatus, ingestDanmaku, sendDanmaku, subscribe } from './danmaku/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 7788;

const app = express();
// 影子窗口回灌的是 protobuf 二进制（base64 后更大），上限放宽到 2MB
app.use(express.json({ limit: '2mb' }));

// 15 秒内复用解析结果，避免前端重连时把平台接口打爆
const cache = new Map();
const accountEdits = new Map();
onSessionChange(platform => {
  for (const [key, entry] of cache) if (entry.platform === platform) cache.delete(key);
});
const CACHE_TTL = 15_000;

// 每次新观察都取代同房间的旧任务。只保留尚未结束的任务，不按完成时间排序。
const observations = new Map();
function observe(platform, roomId) {
  const key = roomKey(platform, roomId);
  const signal = sessionSignal(platform);
  const current = () => observations.get(key) === current && !signal.aborted;
  observations.set(key, current);
  for (const [id, hit] of cache) {
    if (hit.room === key) cache.delete(id);
  }
  return {
    current,
    finish() { if (observations.get(key) === current) observations.delete(key); },
  };
}

function failurePatch(err) {
  const status = ['ACCESS_DENIED', 'DOUYIN_ACCESS_DENIED', 'DOUYIN_VERIFICATION', 'DOUYIN_RATE_LIMIT'].includes(err.code)
    ? 'restricted' : ['NO_STREAM', 'DOUYIN_NO_STREAM'].includes(err.code) ? 'no_stream' : 'unknown';
  return { status, lastChecked: Date.now(), lastError: '平台资料暂时不可用' };
}

function expired() {
  throw Object.assign(Error('房间会话或状态已改变，请重新进入'), { code: 'ROOM_CHANGED', retryable: false });
}

// Express 4 不会自动把异步路由的 rejected Promise 交给错误中间件。
const asyncRoute = (handler) => (req, res, next) => handler(req, res).catch(next);

function withProxy(data, platform) {
  return {
    ...data,
    key: roomKey(platform, data.roomId),
    author: PLATFORMS[platform]?.name || platform,
    // 封面同样走代理：各平台图片 CDN 会校验 Referer，直连在浏览器里多半 403
    cover: data.cover ? proxyURL(platform, data.cover, { image: true, hasBackup: !!data.coverAlt }) : '',
    coverAlt: data.coverAlt ? proxyURL(platform, data.coverAlt, { image: true }) : '',
    avatar: data.avatar ? proxyURL(platform, data.avatar, { image: true }) : '',
    // r/n 让代理在断流时能自己重新解析一条新签名（CDN 的地址是一次性的）
    streams: (data.streams || []).map((s) => ({
      ...s,
      url: proxyURL(platform, s.url, { room: data.roomId, name: s.name, q: s.rate ?? s.qn ?? s.bitRate ?? '' }),
    })),
  };
}

app.get('/api/platforms', (_req, res) => {
  res.json(
    Object.values(PLATFORMS).map((p) => ({ id: p.id, name: p.name, color: p.color })),
  );
});

/**
 * 账号：桌面端登录窗口把整份 cookie 推给这里，解析器和弹幕连接器共用。
 * cookie 只存在本机 data/accounts.json，接口不回传完整内容。
 */
app.get('/api/accounts', (_req, res) => {
  res.json(
    accounts.listAccounts().map((item) => ({
      ...item,
      name: PLATFORMS[item.platform]?.name || item.platform,
      color: PLATFORMS[item.platform]?.color || '',
      loginUrl: accounts.LOGIN_URL[item.platform],
    })),
  );
});

app.post('/api/accounts/:platform', async (req, res) => {
  const platform = String(req.params.platform || '');
  if (!accounts.ACCOUNT_PLATFORMS.includes(platform)) {
    return res.status(400).json({ error: '未知平台' });
  }
  const cookie = String(req.body?.cookie || '').trim();
  if (!cookie) return res.status(400).json({ error: '缺少 cookie' });

  try {
    const edit = Symbol();
    accountEdits.set(platform, edit);
    let nickname = String(req.body?.nickname || '').trim();
    if (!nickname) nickname = await accounts.probeNickname(platform, cookie).catch(() => '');
    if (accountEdits.get(platform) !== edit || res.destroyed) {
      return res.status(409).json({ error: '账号操作已过期' });
    }
    const saved = await accounts.saveAccount(platform, cookie, { nickname });
    res.json(saved);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/accounts/:platform', asyncRoute(async (req, res) => {
  const platform = String(req.params.platform || '');
  if (!accounts.ACCOUNT_PLATFORMS.includes(platform)) {
    return res.status(400).json({ error: '未知平台' });
  }
  accountEdits.delete(platform);
  const removed = await accounts.removeAccount(platform);
  res.json(removed);
}));

app.get('/api/danmaku/status', (req, res) => {
  const platform = String(req.query.platform || '');
  const status = getDanmakuStatus(platform);
  if (!status || !PLATFORMS[platform]) return res.status(400).json({ error: '未知平台' });
  // maxLength 用平台自己的上限（各平台不一样），不要在这里覆盖成全局兜底值
  res.json(status);
});

/**
 * 发送弹幕：以 LiveHub 里登录的账号身份发出去。
 * 平台拒绝时把原因翻成中文再回给前端，前端直接 toast 展示。
 */
app.post('/api/danmaku/send', async (req, res) => {
  const platform = String(req.body?.platform || '');
  const roomId = String(req.body?.room || '');
  const content = String(req.body?.content ?? '');
  if (!PLATFORMS[platform] || !roomId) {
    return res.status(400).json({ error: '缺少 platform 或 room 参数' });
  }
  if (!content.trim()) return res.status(400).json({ error: '弹幕内容为空' });

  try {
    const result = await sendDanmaku(platform, roomId, {
      content,
      color: req.body?.color,
    });
    res.json(result);
  } catch (err) {
    console.error(`[danmaku] ${platform}:${roomId} 发送失败:`, err.message);
    // 未登录 / 不支持 / 需要桌面端代发 属于配置问题，用 400 让前端给出可操作的提示
    const configError = ['no_auth', 'unsupported', 'unknown_platform', 'need_desktop'].includes(err.sendCode);
    res.status(configError ? 400 : 429).json({ error: err.message, code: err.sendCode || 'failed' });
  }
});

/**
 * 回查回显：桌面端在页面里发完弹幕后，用来确认「平台真的收了吗」。
 * 有些平台（斗鱼）不把回显写进页面 DOM，只能靠平台回推来判定。
 */
app.get('/api/danmaku/echo', (req, res) => {
  const platform = String(req.query.platform || '');
  const roomId = String(req.query.room || '');
  const content = String(req.query.content || '');
  if (!PLATFORMS[platform] || !roomId) return res.status(400).json({ error: '缺少 platform 或 room' });
  const since = Number(req.query.since) || 30_000;
  const seen = findEcho(platform, roomId, content, Math.min(Math.max(since, 5_000), 120_000));
  // known=false 表示这个房间当前没有活跃弹幕流，结论不可用
  res.json({ seen: seen === true, known: seen !== null });
});

/**
 * 影子窗口回灌：桌面端把抖音页面 im/fetch 的响应体分片 POST 上来。
 * 服务端只做解码和分发，不保存任何东西。
 */
app.post('/api/danmaku/ingest', (req, res) => {
  const platform = String(req.body?.platform || '');
  const roomId = String(req.body?.room || '');
  const frames = Array.isArray(req.body?.frames) ? req.body.frames : [];
  if (!PLATFORMS[platform] || !roomId || !frames.length) {
    return res.status(400).json({ error: '缺少 platform / room / frames' });
  }
  const buffers = [];
  for (const frame of frames.slice(0, 64)) {
    if (typeof frame === 'string' && frame) buffers.push(Buffer.from(frame, 'base64'));
  }
  const decoded = ingestDanmaku(platform, roomId, buffers);
  res.json({ ok: true, decoded });
});

/**
 * 弹幕推送用 SSE：单向、自动重连，比再开一条 WebSocket 简单。
 * 同一个房间的多个页面共享一条上游连接。
 */
app.get('/api/danmaku/stream', (req, res) => {
  const platform = String(req.query.platform || '');
  const roomId = String(req.query.room || '');
  if (!PLATFORMS[platform] || !roomId) return res.status(400).json({ error: '缺少 platform 或 room 参数' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let blocked = !res.write(': connected\n\n');
  let status = null;
  const pending = [];

  // write(false) 已接收当前消息。等待 drain 时只保留最新状态和最近一屏弹幕。
  const send = (kind, payload) => {
    if (res.writableEnded || res.destroyed) return;
    if (blocked) {
      if (kind === 'status') status = payload;
      else {
        pending.push(payload);
        if (pending.length > BACKLOG_MAX) pending.shift();
      }
      return;
    }
    const cursor = payload.eventId ? `id: ${payload.eventId}\n` : '';
    blocked = !res.write(`event: ${kind}\n${cursor}data: ${JSON.stringify(payload)}\n\n`);
  };
  const flush = () => {
    blocked = false;
    if (status) {
      send('status', status);
      status = null;
    }
    while (!blocked && pending.length) send('message', pending.shift());
  };
  res.on('drain', flush);

  let unsubscribe = () => {};
  try {
    unsubscribe = subscribe(platform, roomId, send, req.get('Last-Event-ID'));
  } catch (err) {
    send('status', { platform, roomId, state: 'error', message: err.message, read: false, send: false });
    res.end();
    return;
  }

  const ping = setInterval(() => {
    if (!blocked && !res.writableEnded && !res.destroyed) blocked = !res.write(': ping\n\n');
  }, 20_000);

  const signal = sessionSignal(platform);
  const end = () => res.end();
  signal.addEventListener('abort', end, { once: true });
  res.once('close', () => {
    signal.removeEventListener('abort', end);
    res.off('drain', flush);
    clearInterval(ping);
    unsubscribe();
  });
});

app.get('/api/rooms', asyncRoute(async (_req, res) => {
  const rooms = await listRooms();
  res.json(rooms.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(decorateRoom));
}));

// 观看偏好存在数据目录里，不跟着 localStorage 走：桌面端每次启动是随机端口，
// localStorage 按 origin（含端口）隔离，换了端口偏好就全没了。
app.get('/api/prefs', asyncRoute(async (_req, res) => {
  res.json(await listPrefs());
}));

// room 走的 query 而不是路径参数：房间 key 自带冒号（douyin:123），放路径里要转义
app.put('/api/prefs', asyncRoute(async (req, res) => {
  const key = String(req.query.room || '');
  if (!key) return res.status(400).json({ error: '缺少 room 参数' });
  const patch = req.body && typeof req.body === 'object' ? req.body : {};
  res.json({ prefs: await patchPrefs(key, patch) });
}));

/**
 * 批量刷新目录里的开播状态。
 * 逐个 resolve 会让平台接口立刻限流，所以限制并发 + 最小间隔；
 * 单个房间失败时保留上一次的状态，只记下原因，避免整张目录变灰。
 */
const REFRESH_CONCURRENCY = 3;
const REFRESH_MIN_INTERVAL = 45_000;

// 导入、刷新和播放共用同一套合并规则。取流成功不代表已拿到主播资料。
function roomPatch(room, data) {
  const missingAnchor = room.platform === 'douyin' && !data.anchor && !room.anchor;
  return {
    title: data.title || room.title,
    anchor: data.anchor || room.anchor,
    avatar: data.avatar || room.avatar,
    cover: data.cover || room.cover,
    coverAlt: data.cover ? data.coverAlt : room.coverAlt,
    area: data.area || room.area,
    online: Number(data.online ?? room.online) || 0,
    status: data.live ? 'live' : 'offline',
    live: data.live,
    lastChecked: Date.now(),
    lastError: missingAnchor ? room.lastError || '主播资料待更新' : '',
  };
}

async function refreshCatalog(force) {
  const rooms = await listRooms();
  const now = Date.now();
  const targets = rooms.filter(
    (room) => !observations.has(room.key) && (force || (room.status !== 'restricted' &&
      (!room.lastChecked || now - room.lastChecked > REFRESH_MIN_INTERVAL))),
  );

  const patches = new Map();
  const jobs = new Map();
  const snapshots = new Map(targets.map(room => [room.key, room]));
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const room = targets[cursor++];
      if (observations.has(room.key)) continue;
      jobs.set(room.key, observe(room.platform, room.roomId));
      try {
        const data = await resolveRoom(room.platform, room.roomId, { metadataOnly: true });
        patches.set(room.key, roomPatch(room, data));
      } catch (err) {
        if (err.code !== 'ROOM_MISMATCH') patches.set(room.key, failurePatch(err));
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(REFRESH_CONCURRENCY, targets.length) }, () => worker()),
  );

  try {
    if (patches.size) await updateRooms(patches, snapshots, new Map([...jobs].map(([k, job]) => [k, job.current])));
  } finally {
    for (const job of jobs.values()) job.finish();
  }
  const updated = await listRooms();
  return {
    rooms: updated.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(decorateRoom),
    refreshed: jobs.size,
    failed: [...patches.values()].filter(patch => patch.lastError).length,
  };
}

// 多窗口同时打开时共享刷新。强制刷新排在正在执行的增量刷新后，保持总并发上限。
let refreshTask;
let forcedRefresh;
app.post('/api/rooms/refresh', asyncRoute(async (req, res) => {
  if (req.body?.force && !forcedRefresh) {
    forcedRefresh = Promise.resolve(refreshTask)
      .catch(() => {})
      .then(() => refreshCatalog(true))
      .finally(() => { forcedRefresh = null; });
  }
  if (!forcedRefresh && !refreshTask) {
    refreshTask = refreshCatalog(false).finally(() => { refreshTask = null; });
  }
  res.json(await (forcedRefresh || refreshTask));
}));

function decorateRoom(room) {
  return {
    ...room,
    cover: room.cover ? proxyURL(room.platform, room.cover, { image: true, hasBackup: !!room.coverAlt }) : '',
    coverAlt: room.coverAlt ? proxyURL(room.platform, room.coverAlt, { image: true }) : '',
    avatar: room.avatar ? proxyURL(room.platform, room.avatar, { image: true }) : '',
  };
}

app.post('/api/rooms', async (req, res) => {
  try {
    const { input, platform: hint } = req.body || {};
    const { platform, roomId } = await parseInput(input, hint);
    // 先落盘，之后尽力补充主播名、封面与开播状态；元数据失败不会丢掉用户导入的房间。
    const { room, added } = await addRoom({
      platform,
      roomId,
      title: `${PLATFORMS[platform].name} 房间 ${roomId}`,
      anchor: '',
      cover: '',
      avatar: '',
      live: false,
      lastChecked: null,
    });
    // 用户主动重复导入也应刷新。用快照防止慢请求覆盖期间取得的新资料。
    const job = observe(platform, room.roomId);
    let changed = new Map();
    try {
      const patch = await resolveRoom(platform, room.roomId, { metadataOnly: true })
        .then(data => roomPatch(room, data), err => err.code === 'ROOM_MISMATCH' ? null : failurePatch(err));
      if (patch) changed = await updateRooms(new Map([[room.key, patch]]), new Map([[room.key, room]]),
        new Map([[room.key, job.current]]));
    } finally {
      job.finish();
    }
    const result = changed.get(room.key) || await getRoom(room.key);
    if (!result) return res.status(404).json({ error: '房间已移除' });
    const pending = !!result.lastError || !result.lastChecked;
    res.json({ ...decorateRoom(result), added, pending });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/rooms/:key', asyncRoute(async (req, res) => {
  observations.delete(req.params.key);
  for (const [key, hit] of cache) if (hit.room === req.params.key) cache.delete(key);
  const ok = await removeRoom(req.params.key);
  res.json({ ok });
}));

app.post('/api/rooms/reorder', asyncRoute(async (req, res) => {
  const keys = Array.isArray(req.body?.keys) ? req.body.keys : [];
  res.json(await reorderRooms(keys));
}));

app.patch('/api/rooms/:key', asyncRoute(async (req, res) => {
  const patch = {};
  if (typeof req.body?.title === 'string') patch.customTitle = req.body.title.slice(0, 80);
  if (typeof req.body?.pinned === 'boolean') patch.pinned = req.body.pinned;
  const room = await updateRoom(req.params.key, patch);
  res.json(room || { error: '房间不存在' });
}));

/**
 * 卡顿取证：前端检测到画面停顿时，把前后 30 秒的播放状态发过来落盘。
 * 只写本地文件、不上传，用于「用户说卡但开发环境复现不出来」时定位。
 */
/** 快速测一次公网下行（KB/s），用于和播放器的下载速度对照 */
let lastSpeedTestAt = 0;
async function quickSpeedTest() {
  const LIMIT_BYTES = 6 * 1024 * 1024;
  const LIMIT_MS = 2500;
  let bytes = 0;
  try {
    const res = await fetch(`https://speed.cloudflare.com/__down?bytes=8000000&t=${Date.now()}`, {
      signal: AbortSignal.timeout(LIMIT_MS + 3000),
      cache: 'no-store',
    });
    const reader = res.body.getReader();
    // 从「收到第一块数据」开始计时：把 TLS 握手和建连排除掉，
    // 否则 2 秒窗口里大半是握手，读出来只有真实速度的零头。
    let t0 = 0;
    while (bytes < LIMIT_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!t0) t0 = Date.now();
      bytes += value.length;
      if (Date.now() - t0 > LIMIT_MS) break;
    }
    await reader.cancel().catch(() => {});
    const secs = t0 ? (Date.now() - t0) / 1000 : 0;
    return secs > 0.3 ? Math.round(bytes / 1024 / secs) : -1;
  } catch {
    return -1;
  }
}

function diagnosticsFile() {
  return path.join(process.env.LIVEHUB_DATA_DIR || path.join(ROOT, 'data'), 'diagnostics.jsonl');
}

app.get('/api/diagnostics/export', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Cross-Origin-Resource-Policy', 'same-origin');
  res.set('X-Content-Type-Options', 'nosniff');
  try {
    const data = await exportDiagnostics(diagnosticsFile());
    res.attachment('livehub-diagnostics.json').json(data);
  } catch {
    res.status(500).json({ error: '无法读取本地诊断记录' });
  }
});

app.post('/api/diagnostics', async (req, res) => {
  try {
    const file = diagnosticsFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const isFirstFrame = req.body?.kind === 'first_frame';
    // 卡顿时下载测速文件会和视频争带宽。默认只记本地指标，排障时可显式开启。
    let netKBs = null;
    if (!isFirstFrame &&
        process.env.LIVEHUB_SPEED_TEST === '1' &&
        (req.body?.kind === 'freeze' || req.body?.kind === 'waiting') &&
        Date.now() - lastSpeedTestAt >= 60_000) {
      lastSpeedTestAt = Date.now();
      netKBs = await quickSpeedTest();
    }
    // 超过 3MB 就滚一份，避免无限增长
    try {
      const st = await fs.stat(file);
      if (st.size > 3 * 1024 * 1024) await fs.rename(file, file + '.1');
    } catch {}
    // at 保持 UTC（便于程序处理），另存一份本机时间，避免人工看日志时把 UTC 当成北京时间
    const now = new Date();
    const localAt = now.toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-');
    const record = isFirstFrame
      ? { at: now.toISOString(), localAt, ...sanitizeFirstFrame(req.body, PLATFORMS) }
      : { at: now.toISOString(), localAt, netKBs, ...req.body };
    const line = JSON.stringify(record) + '\n';
    await fs.appendFile(file, line);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// 只在桌面服务上提供，房间目录刷新和代理重签不启动窗口或等待页面。
const desktopPlayback = new WeakMap();

// 缓存命中只复用结果，不把上次观察重新写成今天的新状态。抖音只共享同页在途请求。
async function resolveCached(platform, roomId, opts, fresh, shadow, client) {
  const { qn, rate, ratio, quality } = opts;
  const key = JSON.stringify([platform, roomId, qn, rate, ratio, quality]);
  const generation = shadow?.playbackSession?.(roomId);
  const signal = sessionSignal(platform);
  const checkAccess = () => {
    signal.throwIfAborted();
    checkDesktopAccess(shadow, roomId);
    if (generation !== shadow?.playbackSession?.(roomId)) expired();
  };
  const hit = cache.get(key);
  if (!fresh && hit && hit.shadow === shadow && hit.generation === generation &&
      (hit.pending || Date.now() - hit.at < CACHE_TTL)) {
    checkAccess();
    if (hit.pending) hit.clients.add(client);
    return hit.pending || hit.data;
  }

  const room = roomKey(platform, roomId);
  const job = observe(platform, roomId);
  const entry = { platform, generation, room, shadow, clients: new Set([client]) };
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, entry);
  entry.pending = (async () => {
    const before = await getRoom(room).catch(() => null);
    const current = () => job.current() && generation === shadow?.playbackSession?.(roomId) &&
      [...entry.clients].some(response => !response.destroyed);
    const save = async patch => {
      if (!before || !current()) return;
      await updateRooms(new Map([[room, patch]]), new Map([[room, before]]), new Map([[room, current]]))
        .catch(() => console.warn('[store] 直播间资料更新失败'));
    };
    try {
      checkAccess();
      if (!current()) expired();
      const data = await resolveRoom(platform, roomId, { ...opts, checkAccess }).catch(async err => {
        checkAccess();
        if (!current()) expired();
        if (!shadow || err.code !== 'DOUYIN_EMPTY_RESPONSE') throw err;
        const result = await fromDesktopPlayback(shadow, roomId);
        if (!result) throw err;
        return result;
      });
      checkAccess();
      if (!current()) expired();
      const pageLive = shadow?.playbackState?.(roomId);
      if (pageLive != null && pageLive !== data.live) {
        throw Object.assign(Error('开播状态不一致，请稍后手动重试'), { code: 'STATUS_CONFLICT', retryable: false });
      }
      if (before) await save(roomPatch(before, data));
      checkAccess();
      if (!current()) expired();
      if (platform !== 'douyin' && cache.get(key) === entry) {
        cache.set(key, { platform, room, data, at: Date.now() });
      }
      return data;
    } catch (err) {
      if (err.code !== 'ROOM_MISMATCH') await save(failurePatch(err));
      throw err;
    }
  })().finally(() => {
    job.finish();
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.pending;
}

app.get('/api/resolve', async (req, res) => {
  const platform = String(req.query.platform || '');
  const roomId = String(req.query.room || '');
  if (!Object.hasOwn(PLATFORMS, platform) || !roomId) return res.status(400).json({ error: '缺少 platform 或 room 参数' });

  try {
    const shadow = platform === 'douyin' ? desktopPlayback.get(req.socket.server) : undefined;
    const signal = sessionSignal(platform);
    const { qn, rate, ratio, quality } = req.query;
    const { loadAlternates, ...data } = await resolveCached(platform, roomId,
      { qn, rate, ratio, quality }, req.query.fresh === '1', shadow, res);
    signal.throwIfAborted();
    if (platform === 'douyu' && req.query.lines === 'extra') {
      const streams = loadAlternates ? await inSession(platform, loadAlternates) : [];
      signal.throwIfAborted();
      return res.json(withProxy({ roomId: data.roomId, streams }, platform));
    }
    const payload = withProxy(data, platform);
    if (loadAlternates) payload.hasAlternates = true;
    res.json(payload);
  } catch (err) {
    // 解析器已完成有限恢复或明确要求停止。只传递可展示的错误，不回传上游正文。
    if (err.retryable === false) {
      return res.status(502).json({
        error: err.message, code: err.code, retryable: false, roomStatus: failurePatch(err).status,
      });
    }
    res.status(502).json({ error: err.message });
  }
});

/**
 * 给流代理用：断流/换线时重新解析出一条新签名地址。
 * 不走 resolveCached —— 要的就是绕过缓存拿新签名；画质也要跟当前那条一致，
 * 否则换线后会悄悄掉档（虎牙 ratio=0 是原画，B站看 qn，斗鱼看 rate）。
 */
async function resolveFreshUrl(platform, roomId, streamName, quality) {
  if (!PLATFORMS[platform]) return null;
  const key = { huya: 'ratio', bilibili: 'qn', douyu: 'rate' }[platform];
  const opts = {};
  if (key && quality !== '' && quality !== undefined && Number.isFinite(Number(quality))) {
    opts[key] = Number(quality);
  }
  const data = await resolveRoom(platform, roomId, opts);
  const list = data.streams || [];
  if (!list.length) return null;
  let hit = streamName ? list.find((s) => s.name === streamName) : null;
  if (streamName && !hit && data.loadAlternates) {
    hit = (await data.loadAlternates()).find(s => s.name === streamName);
  }
  return (hit || list[0]).url;
}

app.get('/api/proxy', (req, res) => proxyHandler(req, res, {
  resolveFresh: (platform, ...args) => inSession(platform, () => resolveFreshUrl(platform, ...args)),
  fetchPicture: desktopPlayback.get(req.socket.server)?.fetchPicture,
}));

app.use('/vendor/hls.js', express.static(path.join(ROOT, 'node_modules/hls.js/dist')));
app.use('/vendor/mpegts.js', express.static(path.join(ROOT, 'node_modules/mpegts.js/dist')));
app.use(express.static(path.join(ROOT, 'web')));

// async 路由抛错不会自动进 Express 的默认处理，这里统一收口
app.use((err, req, res, _next) => {
  console.error(`[http] ${req.method} ${req.originalUrl} →`, err.message);
  if (res.headersSent) return res.destroy();
  res.status(500).json({ error: '服务端处理异常' });
});

/**
 * 直播流是长连接，客户端切清晰度/关页面时会主动断开上游，
 * undici 抛 `TypeError: terminated` / EPIPE 属于正常现象，不能让它把整个进程带走。
 */
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err?.stack || err);
});

/** 启动 HTTP 服务。桌面端直接调用（端口传 0 让系统分配），CLI 走下面的直接运行分支。 */
export function startServer({ port = PORT, douyinShadow } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      console.log(`\n  LiveHub 已启动  →  http://127.0.0.1:${actual}\n`);
      resolve({ server, port: actual });
    });
    if (douyinShadow) desktopPlayback.set(server, douyinShadow);
    server.once('error', reject);
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  startServer().catch((err) => {
    console.error('LiveHub 启动失败:', err.message);
    process.exit(1);
  });
}
