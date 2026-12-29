// 目录刷新、进房和代理重签共用房间身份与会话校验，重签不读解析缓存。
import { PLATFORMS, resolveRoom } from './resolvers/index.js';
import { roomResult } from './resolvers/contract.js';
import { checkDesktopAccess, fromDesktopPlayback } from './resolvers/douyin.js';
import { onSessionChange, sessionSignal } from './lib/session.js';
import { getRoom, listRooms, roomKey, updateRooms } from './store.js';

export function forgetRoom(key) {
  observations.delete(key);
  for (const [id, hit] of cache) if (hit.room === key) cache.delete(id);
}

// 15 秒内复用解析结果，避免前端重连时把平台接口打爆
const cache = new Map();
onSessionChange(platform => {
  for (const [key, entry] of cache) if (entry.platform === platform) cache.delete(key);
});
const CACHE_TTL = 15_000;

// 每次新观察都取代同房间的旧任务。只保留尚未结束的任务，不按完成时间排序。
const observations = new Map();
export function observe(platform, roomId) {
  const key = roomKey(platform, roomId);
  const signal = sessionSignal(platform);
  const current = () => observations.get(key) === current && !signal.aborted;
  forgetRoom(key);
  observations.set(key, current);
  return {
    current,
    finish() { if (observations.get(key) === current) observations.delete(key); },
  };
}

// 仅返回固定分类，丢弃原始异常中的 URL、凭据、地址等信息。
export function networkFailure(err) {
  if (!err || err.retryable === false || err.name === 'AbortError') return null;
  const code = String(err.cause?.code || err.code || '');
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns';
  if (err.cause?.name === 'TimeoutError' || err.name === 'TimeoutError' || /^(?:ETIMEDOUT|UND_ERR_.*TIMEOUT)$/.test(code)) return 'timeout';
  if (/^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_VERIFY_|DEPTH_ZERO_)/.test(code)) return 'tls';
  if (/^(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPIPE|UND_ERR_SOCKET)$/.test(code)) return 'connection';
  if (err instanceof TypeError && err.message === 'fetch failed') return 'connection';
  return null;
}

export function failurePatch(err) {
  const status = ['ACCESS_DENIED', 'DOUYIN_ACCESS_DENIED', 'DOUYIN_VERIFICATION', 'DOUYIN_RATE_LIMIT'].includes(err.code)
    ? 'restricted' : ['NO_STREAM', 'DOUYIN_NO_STREAM'].includes(err.code) ? 'no_stream' : 'unknown';
  const failure = status === 'unknown' ? networkFailure(err) : null;
  return { status, lastChecked: Date.now(), lastError: '平台资料暂时不可用',
    failure: failure || (err.retryable === false ? 'manual' : 'other') };
}

function expired() {
  throw Object.assign(Error('房间会话或状态已改变，请重新进入'), { code: 'ROOM_CHANGED', retryable: false });
}

// 导入、刷新和播放共用同一套合并规则。取流成功不代表已拿到主播资料。
export function roomPatch(room, data) {
  const missingAnchor = room.platform === 'douyin' && !data.anchor && !room.anchor;
  return {
    title: data.title || room.title,
    anchor: data.anchor || room.anchor,
    avatar: data.avatar || room.avatar,
    cover: data.cover || room.cover,
    coverAlt: data.cover ? data.coverAlt : room.coverAlt,
    area: data.area || room.area,
    online: Number(data.online ?? room.online) || 0,
    failure: null,
    status: data.live ? 'live' : 'offline',
    live: data.live,
    lastChecked: Date.now(),
    lastError: missingAnchor ? room.lastError || '主播资料待更新' : '',
  };
}

/**
 * 批量刷新目录里的开播状态。
 * 逐个 resolve 会让平台接口立刻限流，所以限制并发 + 最小间隔；
 * 单个房间失败时保留上一次的状态，只记下原因，避免整张目录变灰。
 */
const REFRESH_CONCURRENCY = 3;
const REFRESH_MIN_INTERVAL = 45_000;

export async function refreshCatalog(force, recovery = false, onRoom = null) {
  const rooms = await listRooms();
  const now = Date.now();
  const targets = rooms.filter(room => {
    if (observations.has(room.key)) return false;
    if (force) return true;
    if (room.status === 'restricted' || room.failure === 'manual') return false;
    const age = now - room.lastChecked;
    // 旧版未记录错误类型，允许对历史黄点重新核实一次。
    if (recovery) return room.status === 'unknown' && room.failure !== 'other' && age >= 3000;
    return !room.lastChecked || age > REFRESH_MIN_INTERVAL;
  });

  // 先处理等待最久的房间，避免同一个不可达平台长期挡住后面的房间。
  if (recovery) targets.sort((a, b) => a.lastChecked - b.lastChecked);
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
        // 网络仍然不通时，每个恢复任务只试一次，避免把整份目录逐个打到超时。
        if (recovery && networkFailure(err)) return;
      } finally {
        const patch = patches.get(room.key);
        if (patch && jobs.get(room.key).current()) onRoom?.({ ...room, ...patch });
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
    rooms: updated.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
    refreshed: jobs.size,
    failed: [...patches.values()].filter(patch => patch.lastError).length,
  };
}

// 缓存命中只复用结果，不把上次观察重新写成今天的新状态。抖音只共享同页在途请求。
export async function resolveCached(platform, roomId, opts, fresh, shadow, client) {
  const { qn, rate, ratio, quality } = opts;
  const key = JSON.stringify([platform, roomId, qn, rate, ratio, quality]);
  shadow?.preparePlayback?.(roomId, fresh);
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
      const desktopLive = platform === 'douyin' && generation && shadow?.recentLive ? {
        get waitMs() { return shadow.liveWaitMs(roomId); },
        read: () => {
          if (!current()) expired();
          return shadow.recentLive(roomId);
        },
        watch: wake => shadow.watchLive(roomId, wake),
      } : undefined;
      const data = await resolveRoom(platform, roomId, { ...opts, checkAccess, desktopLive }).catch(async err => {
        checkAccess();
        if (!current()) expired();
        if (!shadow || err.code !== 'DOUYIN_EMPTY_RESPONSE') throw err;
        const result = await fromDesktopPlayback(shadow, roomId);
        if (!result) throw err;
        return roomResult(platform, roomId, result);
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

/**
 * 给流代理用：断流/换线时重新解析出一条新签名地址。
 * 不走 resolveCached —— 要的就是绕过缓存拿新签名；画质也要跟当前那条一致，
 * 否则换线后会悄悄掉档（虎牙 ratio=0 是原画，B站看 qn，斗鱼看 rate）。
 */
export async function resolveFreshUrl(platform, roomId, streamName, quality) {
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
