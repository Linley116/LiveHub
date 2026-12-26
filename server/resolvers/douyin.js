// 抖音直播解析：web/enter 接口，流地址在 stream_url 里。
import { assertRoom } from '../lib/room-identity.js';
import { CookieJar, getText, request } from '../lib/http.js';
import { onSessionChange } from '../lib/session.js';
import { applyAccount } from '../accounts.js';

let jar = new CookieJar();
onSessionChange(platform => {
  if (platform !== 'douyin') return;
  jar = new CookieJar();
  sessionReady = null;
});
let sessionReady = null;
let sessionAt = 0;
// ttwid 会过期，而且首次拿不到页面时不能把失败结果一直缓存着——
// 否则一次网络抖动会让之后所有解析都走空会话，表现就是「抖音时好时坏」。
const SESSION_TTL = 30 * 60 * 1000;

export const meta = { id: 'douyin', name: '抖音', color: '#00f2ea' };

const ENTER_PARAMS = {
  aid: '6383',
  app_name: 'douyin_web',
  live_id: '1',
  device_platform: 'web',
  language: 'zh-CN',
  enter_from: 'web_live',
  cookie_enabled: 'true',
  screen_width: '1920',
  screen_height: '1080',
  browser_language: 'zh-CN',
  browser_platform: 'MacIntel',
  browser_name: 'Chrome',
  browser_version: '131.0.0.0',
};

const QUALITY_LABEL = {
  ORIGIN: '原画',
  FULL_HD1: '原画',
  HD1: '高清',
  SD1: '标清',
  SD2: '标清 2',
  LD1: '流畅',
  LD2: '流畅 2',
  ORIGION: '原画',
};

// 这些失败已在解析器内处理完毕，不再让播放器按普通 502 重试。
// 上游正文可能带房间或账号信息，只向页面返回固定提示。
function fail(code, message) {
  throw Object.assign(new Error(message), { code, retryable: false });
}

function checkAccess(status, message = '') {
  if (status === 429 || /频繁|限流|too many requests|rate.?limit/i.test(message)) {
    fail('DOUYIN_RATE_LIMIT', '抖音请求过于频繁，请稍后手动重试');
  }
  if (/验证|风控|captcha|verify|verification/i.test(message)) {
    fail('DOUYIN_VERIFICATION', '抖音需要验证，请在官方页面完成验证后重试');
  }
  if ([401, 403, 412].includes(status) || /登录|访问受限|禁止访问|access denied|forbidden/i.test(message)) {
    fail('DOUYIN_ACCESS_DENIED', '抖音访问受限，请在官方页面检查登录状态与观看权限');
  }
}

async function initSession(roomId) {
  const res = await request(`https://live.douyin.com/${roomId || ''}`, {
    jar,
    headers: { Referer: 'https://live.douyin.com/' },
  }).catch(() => null);
  if (!res) return false;
  // 只检查页面开头的明确验证提示，避免下载和缓存整份页面。
  const reader = res.body?.getReader();
  try {
    checkAccess(res.status, res.redirected ? new URL(res.url).pathname : '');
    if (reader && res.ok) {
      const { value } = await reader.read();
      const head = new TextDecoder().decode(value?.subarray(0, 8192));
      const title = head.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];
      if (title && /安全验证|请完成验证|captcha|访问受限|访问频繁/i.test(title)) checkAccess(200, title);
    }
    return res.ok;
  } finally {
    reader?.cancel().catch(() => {});
  }
}

async function ensureSession(roomId, { force = false } = {}) {
  const fresh = sessionReady && Date.now() - sessionAt < SESSION_TTL;
  if (fresh && !force) return sessionReady;

  sessionAt = Date.now();
  const pending = initSession(roomId);
  sessionReady = pending;
  let ready = false;
  try {
    ready = await pending;
  } finally {
    if (!ready && sessionReady === pending) sessionReady = null;
  }
}

function invalidResponse() {
  fail('DOUYIN_INVALID_RESPONSE', '抖音房间信息格式异常，请稍后重试');
}

/** 空正文与缺失房间可重建一次会话，明确验证、限流或无效格式立即停止。 */
async function fetchEnter(rid) {
  const qs = new URLSearchParams({ ...ENTER_PARAMS, web_rid: rid });
  const text = await getText(`https://live.douyin.com/webcast/room/web/enter/?${qs}`, {
    jar,
    headers: {
      Referer: `https://live.douyin.com/${rid}`,
      Accept: 'application/json, text/plain, */*',
    },
  }).catch((error) => {
    checkAccess(error.status, error.detail);
    throw error;
  });
  if (!text.trim()) return { empty: true };
  let res;
  try {
    res = JSON.parse(text);
  } catch {
    checkAccess(200, text);
    invalidResponse();
  }
  if (!res || typeof res !== 'object' || Array.isArray(res)) invalidResponse();
  // 只看错误字段，直播标题、主播昵称等正常内容也可能含有“验证”等词。
  const data = res.data;
  checkAccess(Number(res.status_code ?? res.code), [
    res.status_msg, res.message, res.msg, res.prompts, res.error,
    data?.message, data?.msg, data?.prompts, data?.status_msg,
  ].filter(value => typeof value === 'string').join(' '));
  if (Number(res.status_code ?? res.code ?? 0) !== 0) invalidResponse();
  if (data?.data != null && !Array.isArray(data.data)) invalidResponse();
  const room = data?.data?.[0];
  if (room?.web_rid != null) assertRoom('douyin', rid, room.web_rid);
  if (room && !['2', '4'].includes(String(room.status))) invalidResponse();
  return { room, user: data?.user || {} };
}

export async function resolve(roomId, opts = {}) {
  const rid = String(roomId).trim();
  await ensureSession(rid);
  opts.checkAccess?.();
  applyAccount('douyin', jar);

  let res = await fetchEnter(rid);
  const firstEmpty = res.empty;
  if (!res.room) {
    // 空白和缺字段共用一次重试预算，避免交替出现时重复请求。
    await new Promise((r) => setTimeout(r, 700 + Math.random() * 600));
    opts.checkAccess?.();
    await ensureSession(rid, { force: true });
    opts.checkAccess?.();
    applyAccount('douyin', jar);
    res = await fetchEnter(rid);
  }
  if (firstEmpty && res.empty) fail('DOUYIN_EMPTY_RESPONSE', '抖音未返回房间信息，请稍后手动重试');
  if (!res.room) fail('DOUYIN_ROOM_MISSING', '未找到抖音房间信息，请检查房间链接后重试');

  const { room, user } = res;
  const live = Number(room.status) === 2;

  const result = {
    platform: 'douyin',
    roomId: String(room.web_rid || rid),
    title: room.title || '',
    anchor: room.owner?.nickname || user.nickname || '',
    avatar: pickURL(room.owner?.avatar_thumb) || pickURL(user.avatar_thumb) || '',
    cover: pickURL(room.cover) || '',
    coverAlt: room.cover?.url_list?.[1] || '',
    online: Number(room.stats?.total_user || room.user_count_str || 0),
    live,
    area: room.room_tag?.[0]?.tag_name || '',
    streams: [],
  };
  if (opts.metadataOnly || !live) return result;

  result.streams = extractStreams(room.stream_url);
  if (!result.streams.length) {
    fail('DOUYIN_NO_STREAM', '抖音正在直播但未返回播放地址，请在官方页面检查观看权限');
  }
  return withQualities(result);
}

export function checkDesktopAccess(shadow, roomId) {
  if (shadow?.isBlocked(roomId)) {
    fail('DOUYIN_ACCESS_DENIED', '抖音访问受限，请在官方页面检查验证提示或稍后重试');
  }
}

export async function fromDesktopPlayback(shadow, roomId) {
  checkDesktopAccess(shadow, roomId);
  const playback = await shadow.getPlayback(roomId);
  checkDesktopAccess(shadow, roomId);
  if (!playback || playback.blocked) return null;
  if (playback.offline === true) return { platform: 'douyin', roomId, live: false, streams: [], online: 0 };
  const streams = extractStreams(playback);
  if (!streams.length) return null;
  const { anchor, avatar, cover, coverAlt, title } = playback;
  return withQualities({ platform: 'douyin', roomId, live: true, streams, anchor, avatar, cover, coverAlt, title });
}

function withQualities(result) {
  // 抖音一次就把所有档位下发完了，前端直接本地切档，不需要重新请求
  const seenQuality = new Set();
  result.qualities = [];
  for (const stream of result.streams) {
    if (!stream.quality || seenQuality.has(stream.quality)) continue;
    seenQuality.add(stream.quality);
    result.qualities.push({
      id: stream.quality,
      name: stream.name.replace(/\s*·\s*(HLS|FLV)$/, ''),
    });
  }
  result.quality = result.qualities[0]?.id || '';
  result.qualityMode = 'local';
  return result;
}

function pickURL(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') return obj;
  const list = obj.url_list || obj.uri_list;
  if (Array.isArray(list) && list.length) return list[0];
  if (obj.url) return obj.url;
  return '';
}

/** 抖音流地址有两种下发格式：结构化 stream_url 和 JSON 字符串 pull_data.stream_data */
function extractStreams(streamUrl) {
  const out = [];
  if (!streamUrl) return out;

  const hls = streamUrl.hls_pull_url_map || {};
  for (const [key, url] of Object.entries(hls)) {
    if (!url) continue;
    out.push({ name: `${QUALITY_LABEL[key] || key} · HLS`, type: 'hls', url, quality: key });
  }

  const flv = streamUrl.flv_pull_url || {};
  for (const [key, url] of Object.entries(flv)) {
    if (!url) continue;
    out.push({ name: `${QUALITY_LABEL[key] || key} · FLV`, type: 'flv', url, quality: key });
  }

  if (streamUrl.hls_pull_url) {
    out.push({ name: '原画 · HLS', type: 'hls', url: streamUrl.hls_pull_url });
  }

  if (!out.length) {
    const raw =
      streamUrl.pull_data?.stream_data ||
      streamUrl.live_core_sdk_data?.pull_data?.stream_data;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        for (const item of parsed.data || []) {
          const main = item.main || {};
          if (main.hls) out.push({ name: '原画 · HLS', type: 'hls', url: main.hls });
          if (main.flv) out.push({ name: '原画 · FLV', type: 'flv', url: main.flv });
        }
      } catch {
        /* 忽略解析失败，交给上层报错 */
      }
    }
  }

  const order = { ORIGIN: 0, ORIGION: 0, FULL_HD1: 0, HD1: 1, SD1: 2, SD2: 3, LD1: 4, LD2: 5 };
  // 同档位内优先 FLV：抖音的 HLS 分片是 4 秒一段，播放器只能贴着分片边界走，
  // 实测时间轴每 4 秒才推进一次、帧率掉到 23fps（丢帧却是 0），画面明显一顿一顿。
  // 换成 FLV 后时间轴每 0.5 秒平滑推进、稳定 60fps、延迟反而更低。
  return out.sort(
    (a, b) =>
      (order[a.quality] ?? 9) - (order[b.quality] ?? 9) ||
      (a.type === 'flv' ? -1 : 1),
  );
}
