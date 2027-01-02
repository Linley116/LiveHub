// 抖音直播解析：web/enter 接口，流地址在 stream_url 里。
import { extractStreams } from './douyin-streams.js';
import { assertRoom } from '../lib/room-identity.js';
import { CookieJar, getText, request } from '../lib/http.js';
import { onSessionChange } from '../lib/session.js';
import { applyAccount, getCookie, isLoggedIn, cookieValue } from '../accounts.js';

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
// 仅在刚刚成功握手的桌面会话中复用公开 Cookie。过期或未拿到 Cookie 时仍重建。
const PUBLIC_RETRY_TTL = 60_000;
const PUBLIC_PAGE_BUDGET_MS = 1700;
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
function requestJar(includeAccount) {
  const reqJar = new CookieJar();
  for (const [key, value] of jar.map) reqJar.map.set(key, value);
  if (includeAccount) applyAccount('douyin', reqJar);
  return reqJar;
}

async function fetchEnter(rid, includeAccount, signal, onHeaders) {
  const qs = new URLSearchParams({ ...ENTER_PARAMS, web_rid: rid });
  const text = await getText(`https://live.douyin.com/webcast/room/web/enter/?${qs}`, {
    jar: requestJar(includeAccount), signal, onHeaders, redirect: 'manual', expectedStatus: 200,
    headers: {
      Referer: `https://live.douyin.com/${rid}`,
      Accept: 'application/json, text/plain, */*',
    },
  }).catch((error) => {
    checkAccess(error.status, error.detail);
    if (error.status > 200 && error.status < 400) invalidResponse();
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
  const status = res.status_code ?? res.code ?? 0;
  checkAccess(typeof status === 'string' || typeof status === 'number' ? Number(status) : NaN, [
    res.status_msg, res.message, res.msg, res.prompts, res.error,
    data?.message, data?.msg, data?.prompts, data?.status_msg,
  ].filter(value => typeof value === 'string').join(' '));
  if (status !== 0 && status !== '0') invalidResponse();
  if (data?.data != null && !Array.isArray(data.data)) invalidResponse();
  const room = data?.data?.[0];
  if (room?.web_rid != null) {
    if (!['string', 'number'].includes(typeof room.web_rid)) invalidResponse();
    assertRoom('douyin', rid, room.web_rid);
  }
  if (room && ![2, 4, '2', '4'].includes(room.status)) invalidResponse();
  return { room, user: data?.user || {} };
}

// 同房间官方页已有可用流时，避免一直等到网络超时后再重载这个窗口。
// 收到 HTTP 错误、格式错误、下播或验证提示均走原路径，不用页面覆盖接口结果。
async function enterWithDeadline(rid, includeAccount, opts) {
  const page = !opts.metadataOnly && opts.desktopLive;
  if (!page) return fetchEnter(rid, includeAccount);
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(5000);
  const read = () => {
    opts.checkAccess?.();
    const live = page.read();
    return live && !live.offline && !live.blocked ? desktopResult(rid, live) : null;
  };
  const onDeadline = () => {
    try {
      if (read()) controller.abort(deadline.reason);
    } catch (err) {
      controller.abort(err);
    }
  };
  deadline.addEventListener('abort', onDeadline, { once: true });
  // 收到响应头后保留原有正文读取预算，避免截断平台的验证信息。
  const clearDeadline = () => deadline.removeEventListener('abort', onDeadline);
  try {
    return await fetchEnter(rid, includeAccount, controller.signal, clearDeadline);
  } catch (err) {
    if (err.status || err.retryable === false || (err.name !== 'TimeoutError' &&
        !['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(err.cause?.code))) throw err;
    const result = read();
    if (!result) throw err;
    return { desktop: result };
  } finally {
    clearDeadline();
  }
}

// 空白和缺字段共用一次重试预算。页面就绪、窗口失效或计时结束均清理监听。
async function waitForRetry(page, pageBudget, renew) {
  let unsubscribe;
  let timer;
  try {
    const delay = new Promise(resolve => {
      const backoff = 700 + Math.random() * 600;
      timer = setTimeout(resolve, Math.max(backoff, pageBudget));
      unsubscribe = page?.watch(resolve);
    });
    await Promise.all([delay, renew?.()]);
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
  }
}

export async function resolve(roomId, opts = {}) {
  const rid = String(roomId).trim();
  const startedAt = Date.now();
  const includeAccount = !opts.metadataOnly;
  // 桌面登录态已含设备 Cookie 时，首次请求无需先取公开 Cookie。
  // 有在途握手仍等待结果，避免漏掉验证、限流或换号。
  const completeLogin = includeAccount && opts.desktopLive && isLoggedIn('douyin') &&
    Boolean(cookieValue('douyin', 'ttwid'));
  if (sessionReady || !completeLogin) await ensureSession(rid);
  opts.checkAccess?.();

  const initialSession = sessionReady;
  let res = await enterWithDeadline(rid, includeAccount, opts);
  if (res.desktop) return res.desktop;
  const firstEmpty = res.empty;
  let readAfterRetry;
  if (!res.room) {
    // 只在首次明确空正文时采纳同房间页面。缺字段、下播和访问限制不能走捷径。
    const page = firstEmpty && !opts.metadataOnly ? opts.desktopLive : null;
    const readLive = () => {
      opts.checkAccess?.();
      const playback = page?.read();
      if (playback && !playback.offline && !playback.blocked) return desktopResult(rid, playback);
    };
    if (page) {
      const live = readLive();
      if (live) return live;
    }
    // 登录请求空正文且已有公开会话时，沿用正常退避并监听同房页面，
    // 无需串行等完整个页面预算。等待后重新核验，避免使用过期或已替换的会话。
    const hasPublicSession = () => Boolean(page && initialSession && sessionReady === initialSession &&
      getCookie('douyin') && jar.header('https://live.douyin.com/'));
    const canReusePublic = () => {
      const age = Date.now() - sessionAt;
      return hasPublicSession() && age >= 0 && age < PUBLIC_RETRY_TTL;
    };
    // 给官方页的常见返回时间留出窗口，初始化和首次请求已计入预算。
    const remaining = page?.waitMs ?? 0;
    const elapsed = Date.now() - startedAt;
    const budget = (hasPublicSession() || (page && completeLogin)) && elapsed >= 0
      ? Math.min(remaining, Math.max(0, PUBLIC_PAGE_BUDGET_MS - elapsed)) : remaining;
    // 仅首个登录请求明确空白后，才把必要的公开握手与退避重叠。
    // 即使页面先就绪，也等握手通过访问校验。其他请求已开始握手时共用它。
    const renew = page && completeLogin && !canReusePublic()
      ? () => ensureSession(rid, { force: !!initialSession && sessionReady === initialSession })
      : null;
    await waitForRetry(page, budget, renew);
    const ready = readLive();
    if (ready) return ready;
    // 登录请求明确返回空正文时，原有唯一一次重试已切换到公开会话。
    // 公开 jar 和登录请求隔离，若本轮初始化仍有效，不必再串行加载一次房间页。
    if (!renew && !canReusePublic()) await ensureSession(rid, { force: true });
    const late = readLive();
    if (late) return late;
    // 登录态可能让公开房间返回空正文。仅在此时用公开会话完成原有重试。
    res = firstEmpty ? await enterWithDeadline(rid, false, opts) : await fetchEnter(rid, includeAccount);
    if (res.desktop) return res.desktop;
    if (page) readAfterRetry = readLive;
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
  // 重试期间页面可能已就绪，先确认接口允许播放且有可用地址。
  return readAfterRetry?.() ?? withQualities(result);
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
  return desktopResult(roomId, playback);
}

function desktopResult(roomId, playback) {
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
