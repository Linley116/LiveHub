import { open } from 'node:fs/promises';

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

function safePlatform(value, knownPlatforms) {
  const known = typeof value === 'string' && (knownPlatforms
    ? Object.hasOwn(knownPlatforms, value)
    : ['bilibili', 'huya', 'douyu', 'douyin'].includes(value));
  return known ? value : 'unknown';
}

function sanitizeDuration(value) {
  return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER / 10
    ? Math.round(value * 10) / 10 : 0;
}

export function sanitizeFirstFrame(body, knownPlatforms = null) {
  const retries = Number.isSafeInteger(body?.retries) && body.retries >= 0 ? body.retries : 0;
  return {
    kind: 'first_frame',
    platform: safePlatform(body?.platform, knownPlatforms),
    protocol: FIRST_FRAME_PROTOCOLS.has(body?.protocol) ? body.protocol : 'unknown',
    origin: FIRST_FRAME_ORIGINS.has(body?.origin) ? body.origin : 'route',
    method: FIRST_FRAME_METHODS.has(body?.method) ? body.method : 'fallback',
    retried: Boolean(body?.retried) || retries > 0,
    retries,
    prepMs: sanitizeDuration(body?.prepMs),
    resolveMs: sanitizeDuration(body?.resolveMs),
    waitMs: sanitizeDuration(body?.waitMs),
    totalMs: sanitizeDuration(body?.totalMs),
  };
}

async function* readRecords(file) {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  try {
    for await (const line of handle.readLines()) {
      let record;
      try { record = JSON.parse(line); } catch { continue; } // 跳过坏行和正在写入的半行
      if (record && typeof record === 'object' && !Array.isArray(record)) yield record;
    }
  } finally {
    await handle.close();
  }
}

function summarize({ platform, protocol, times, waitingCount, freezeCount, periodicCount }) {
  times.sort((a, b) => a - b);
  const n = times.length;
  const mid = Math.floor(n / 2);
  return {
    platform, protocol,
    successCount: n,
    failureCount: null, // 目前只有成功出帧才有记录，不能从等待、重试等事件推算失败数。
    medianMs: !n ? null : n % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2,
    p95Ms: n ? times[Math.ceil(n * 0.95) - 1] : null,
    waitingCount, freezeCount, periodicCount,
  };
}

export async function exportDiagnostics(file) {
  const firstFrames = [];
  const groups = new Map();
  for (const source of [file + '.1', file]) {
    for await (const row of readRecords(source)) {
      const isFrame = row.kind === 'first_frame';
      if (!isFrame && !['waiting', 'freeze', 'periodic'].includes(row.kind)) continue;
      const platform = safePlatform(row.platform);
      const type = isFrame ? row.protocol : row.engine;
      const protocol = FIRST_FRAME_PROTOCOLS.has(type) ? type : 'unknown';
      if (isFrame) {
        // 旧日志与手工写入的行都不可信。仅接受符合写入格式的白名单值。
        const frame = sanitizeFirstFrame(row);
        if (!FIRST_FRAME_FIELDS.every(key => row[key] === frame[key])) continue;
        firstFrames.push(Object.fromEntries(FIRST_FRAME_FIELDS.map(key => [key, frame[key]])));
      }
      const key = platform + ':' + protocol;
      if (!groups.has(key)) {
        groups.set(key, { platform, protocol, times: [], waitingCount: 0, freezeCount: 0, periodicCount: 0 });
      }
      const group = groups.get(key);
      if (isFrame) group.times.push(row.totalMs);
      else if (row.kind === 'waiting') group.waitingCount++;
      else if (row.kind === 'freeze') group.freezeCount++;
      else group.periodicCount++;
    }
  }
  return { firstFrames, summary: Array.from(groups.values(), summarize) };
}
