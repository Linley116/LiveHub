// 首帧耗时诊断字段白名单：只保留最少的匿名统计字段，避免写入账号、房间、URL 或凭据。

export const FIRST_FRAME_FIELDS = [
  'kind',
  'platform',
  'protocol',
  'origin',
  'method',
  'retried',
  'retries',
  'prepMs',
  'resolveMs',
  'waitMs',
  'totalMs',
];

const FIRST_FRAME_ORIGINS = new Set(['card', 'sidebar', 'route']);
const FIRST_FRAME_METHODS = new Set(['rvfc', 'fallback']);
const FIRST_FRAME_PROTOCOLS = new Set(['flv', 'hls', 'unknown']);

function sanitizeDuration(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : 0;
}

export function sanitizeFirstFrame(body, knownPlatforms = null) {
  const rawPlatform = String(body?.platform || '');
  const platform = knownPlatforms
    ? (Object.hasOwn(knownPlatforms, rawPlatform) ? rawPlatform : 'unknown')
    : (['bilibili', 'huya', 'douyu', 'douyin'].includes(rawPlatform) ? rawPlatform : 'unknown');
  const rawProtocol = String(body?.protocol || '');
  const protocol = FIRST_FRAME_PROTOCOLS.has(rawProtocol) ? rawProtocol : 'unknown';
  const rawOrigin = String(body?.origin || '');
  const origin = FIRST_FRAME_ORIGINS.has(rawOrigin) ? rawOrigin : 'route';
  const rawMethod = String(body?.method || '');
  const method = FIRST_FRAME_METHODS.has(rawMethod) ? rawMethod : 'fallback';
  const retries = Number.isInteger(body?.retries) && body.retries >= 0 ? body.retries : 0;
  return {
    kind: 'first_frame',
    platform,
    protocol,
    origin,
    method,
    retried: Boolean(body?.retried) || retries > 0,
    retries,
    prepMs: sanitizeDuration(body?.prepMs),
    resolveMs: sanitizeDuration(body?.resolveMs),
    waitMs: sanitizeDuration(body?.waitMs),
    totalMs: sanitizeDuration(body?.totalMs),
  };
}
