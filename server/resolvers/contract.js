// @ts-check
import { assertRoom } from '../lib/room-identity.js';

/**
 * @typedef {'bilibili'|'huya'|'douyu'|'douyin'} Platform
 * @typedef {{metadataOnly?: boolean, checkAccess?: () => void, qn?: string|number,
 *   desktopLive?: {waitMs: number, read: () => unknown, watch: (wake: () => void) => (() => void)|undefined},
 *   ratio?: string|number, rate?: string|number, quality?: string}} ResolveOptions
 * @typedef {{id: Platform, name: string, color: string,
 *   resolve: (id: string, options: ResolveOptions) => Promise<unknown>}} PlatformAdapter
 * @typedef {{type: 'flv'|'hls', url: string, name: string, quality?: string,
 *   codec?: string, format?: string, cdn?: string, unavailable?: boolean,
 *   rate?: number, qn?: number, bitRate?: number, hostIndex?: number, lineIndex?: number}} Line
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export const record = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** @param {unknown} value */
export function records(value) {
  return Array.isArray(value) ? value.filter(record) : [];
}

/** @param {unknown} value */
const text = value => typeof value === 'string' ? value : '';
/** @param {unknown} value */
const id = value => typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value);

/** @param {unknown} value */
function mediaURL(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return '';
  try {
    const url = new URL(value);
    return url.username || url.password ? '' : value;
  } catch { return ''; }
}

/** @param {unknown} value @returns {Line[]} */
export function lines(value) {
  /** @type {Line[]} */
  const result = [];
  if (!Array.isArray(value)) return result;
  for (const item of value) {
    if (!record(item)) continue;
    const url = mediaURL(item.url);
    const type = item.type;
    if (!url || (type !== 'flv' && type !== 'hls')) continue;
    /** @type {Line} */
    const line = { type, url, name: text(item.name) || type.toUpperCase() };
    if (item.unavailable === true) line.unavailable = true;
    for (const key of /** @type {const} */ (['quality', 'codec', 'format', 'cdn'])) {
      if (text(item[key])) line[key] = text(item[key]);
    }
    for (const key of /** @type {const} */ (['rate', 'qn', 'bitRate', 'hostIndex', 'lineIndex'])) {
      const n = Number(id(item[key]) || NaN);
      if (Number.isFinite(n)) line[key] = n;
    }
    result.push(line);
  }
  return result;
}

/** @param {unknown} value */
function qualities(value) {
  return records(value).filter(q => id(q.id)).map(q => ({
    id: id(q.id), name: text(q.name) || id(q.id),
    ...Object.fromEntries(['rate', 'qn', 'bitRate'].filter(k => Number.isFinite(q[k])).map(k => [k, q[k]])),
  }));
}

/** 校验所有来源，只有明确允许的字段能进入缓存、目录和播放器。
 * @param {Platform} platform @param {string} requested @param {unknown} raw
 * @param {ResolveOptions} [opts]
 */
export function roomResult(platform, requested, raw, opts = {}) {
  if (!record(raw) || typeof raw.live !== 'boolean') {
    throw Object.assign(Error('开播状态未知'), { code: 'UNKNOWN_STATUS', retryable: false });
  }
  const roomId = id(raw.roomId);
  const alias = platform === 'bilibili' ? id(raw.shortId) : id(raw.alias);
  assertRoom(platform, requested, roomId, alias);
  if (raw.platform != null && raw.platform !== platform) {
    throw Object.assign(Error('房间平台不匹配'), { code: 'ROOM_MISMATCH', retryable: false });
  }
  const playable = raw.live && !opts.metadataOnly;
  const streams = playable ? lines(raw.streams) : [];
  if (playable && !streams.length) {
    throw Object.assign(Error('正在直播，但没有可用线路'), { code: 'NO_STREAM', retryable: false });
  }
  const load = raw.loadAlternates;
  const online = Number(id(raw.online) || NaN);
  return {
    platform, roomId, live: raw.live, streams,
    shortId: id(raw.shortId) || undefined, alias: id(raw.alias) || undefined,
    title: text(raw.title), anchor: text(raw.anchor), area: text(raw.area), intro: text(raw.intro),
    avatar: mediaURL(raw.avatar), cover: mediaURL(raw.cover), coverAlt: mediaURL(raw.coverAlt),
    online: Number.isFinite(online) ? online : undefined,
    quality: id(raw.quality), qualities: qualities(raw.qualities),
    qualityMode: raw.qualityMode === 'local' ? 'local' : 'remote',
    qualityNote: text(raw.qualityNote), qualityFallback: text(raw.qualityFallback),
    qualityLocked: raw.qualityLocked === true,
    loadAlternates: playable && typeof load === 'function' ? async () => lines(await load()) : undefined,
  };
}

/** @param {PlatformAdapter} adapter @param {string} roomId @param {ResolveOptions} opts */
export async function resolvePlatform(adapter, roomId, opts) {
  const data = await adapter.resolve(roomId, opts);
  return roomResult(adapter.id, roomId, data, opts);
}
