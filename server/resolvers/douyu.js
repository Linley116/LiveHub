// 斗鱼直播解析：破解其 web-encrypt 签名（getEncryption + MD5 链）后调用 getH5PlayV1。
import crypto from 'node:crypto';
import { records } from './contract.js';
import { assertRoom } from '../lib/room-identity.js';
import { CookieJar, getJSON, request } from '../lib/http.js';
import { onSessionChange } from '../lib/session.js';
import { applyAccount } from '../accounts.js';

const HEADERS = { Referer: 'https://www.douyu.com/' };
const DEFAULT_DID = '10000000000000000000000000001501';

let jar = new CookieJar();
onSessionChange(platform => {
  if (platform !== 'douyu') return;
  jar = new CookieJar();
  sessionReady = null;
  keyCache = null;
});
let sessionReady = null;
let keyCache = null; // { data, expire }

export const meta = { id: 'douyu', name: '斗鱼', color: '#ff7900' };

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function checkLogin(res) {
  if (Number(res.error) !== 0 && /登录(?:信息|状态|凭证)?已?(?:过期|失效)|请重新登录/.test(res.msg || '')) {
    throw Object.assign(Error('斗鱼登录已过期，请在「平台账号」中重新登录'), {
      code: 'DOUYU_LOGIN_EXPIRED', retryable: false,
    });
  }
}

async function ensureSession() {
  if (!sessionReady) {
    sessionReady = request('https://www.douyu.com/', { jar, headers: HEADERS }).catch(() => null);
  }
  return sessionReady;
}

/**
 * 拉取签名密钥。斗鱼把密钥放在 /wgapi/livenc/liveweb/websec/getEncryption，
 * 返回里的 key / rand_str / enc_time 参与后续哈希链。
 */
async function getKey(did) {
  if (keyCache && keyCache.expire > Date.now() + 10_000) return keyCache.data;
  const res = await getJSON(
    `https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=${did}`,
    { jar, headers: HEADERS },
  );
  checkLogin(res);
  if (res.error !== 0 || !res.data?.key) throw new Error(`斗鱼密钥获取失败：${res.msg || res.error}`);
  keyCache = { data: res.data, expire: Number(res.data.expire_at) * 1000 };
  return keyCache.data;
}

/**
 * 复刻页面 web-encrypt 的 sign(type=stream)：
 *   u = rand_str; 循环 enc_time 次 u = md5(u + key); 最后 u = md5(u + key + rid + ts)
 */
function sign(keyData, rid, ts) {
  const { key, rand_str: rand, enc_time: rounds, is_special: special } = keyData;
  const suffix = Number(special) === 1 ? '' : `${rid}${ts}`;
  let u = rand;
  for (let i = 0; i < Number(rounds || 1); i++) u = md5(u + key);
  return md5(u + key + suffix);
}

async function getStream(rid, opts = {}) {
  await ensureSession();
  const did = jar.map.get('www.douyu.com|dy_did') || DEFAULT_DID;
  const keyData = await getKey(did);
  const ts = Math.floor(Date.now() / 1000);
  const auth = sign(keyData, rid, ts);
  const rate = Number(opts.rate ?? -1);

  const body = new URLSearchParams({
    enc_data: keyData.enc_data,
    tt: String(ts),
    did,
    auth,
    cdn: opts.cdn || '',
    ver: 'Douyu_new',
    rate: String(rate),
    hevc: '0',
    fa: '0',
    ive: '0',
  }).toString();

  const res = await getJSON(`https://www.douyu.com/lapi/live/getH5PlayV1/${rid}`, {
    jar,
    method: 'POST',
    timeout: opts.timeout,
    headers: {
      ...HEADERS,
      Referer: `https://www.douyu.com/${rid}`,
      Origin: 'https://www.douyu.com',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json, text/plain, */*',
    },
    body,
  });

  checkLogin(res);
  if (Number(res.error) !== 0) throw new Error(`斗鱼取流失败：${res.msg}（code ${res.error}）`);
  return res.data;
}

export async function resolve(roomId, opts = {}) {
  const rid = String(roomId).replace(/\D/g, '') || String(roomId);
  await ensureSession();
  applyAccount('douyu', jar);

  const info = await getJSON(`https://www.douyu.com/betard/${rid}`, { jar, headers: HEADERS });
  const room = info?.room || {};

  const result = {
    platform: 'douyu',
    roomId: String(room.room_id || rid),
    alias: room.show_id || undefined,
    title: room.room_name || '',
    anchor: room.nickname || '',
    avatar: room.owner_avatar || '',
    cover: room.room_pic || '',
    online: Number(room.online || 0),
    live: room.show_status === 1 || room.show_status === '1',
    area: room.cate_name || '',
    streams: [],
  };
  if (!room.room_id) throw new Error('房间不存在');
  assertRoom('douyu', roomId, result.roomId, result.alias);
  if (![0, 1, 2, '0', '1', '2'].includes(room.show_status)) {
    throw Object.assign(Error('斗鱼开播状态未知'), { code: 'UNKNOWN_STATUS', retryable: false });
  }
  if (opts.metadataOnly || !result.live) return result;

  let data;
  try {
    data = await getStream(result.roomId, opts);
  } catch (err) {
    // 指定档位拿不到（多半是原画要登录，或该档位已下线）时回退到自动，保证有画面
    if (err.retryable === false || [401, 403, 412, 429].includes(err.status)) throw err;
    if (opts.rate !== undefined && Number(opts.rate) >= 0) {
      data = await getStream(result.roomId, { ...opts, rate: -1 });
      result.qualityFallback = err.message;
    } else {
      throw err;
    }
  }

  // 斗鱼的 rate 数字越小越清晰：0 = 原画，4 = 蓝光；未登录只能拿到 4
  if (!data?.rtmp_url || !data.rtmp_live) {
    throw Object.assign(Error('斗鱼暂无可用线路'), { code: 'NO_STREAM', retryable: false });
  }
  const qualities = records(data.multirates)
    .map((r) => ({ id: String(r.rate), name: r.name, rate: Number(r.rate) }))
    .sort((a, b) => a.rate - b.rate);

  const base = streamUrl(data);
  result.streams.push({
    name: `${data.rtmp_cdn || '默认'} · FLV`,
    type: 'flv',
    url: base,
    rate: data.rate,
    lineIndex: 0,
  });

  // 默认起播只等主线路。同一份解析结果的后续请求共享一次备用加载。
  const cdns = records(data.cdnsWithName).slice(1, 4);
  if (cdns.length) {
    let pending;
    result.loadAlternates = () => pending ??= loadAlternates(result.roomId, data.rate, base, cdns);
  }

  result.qualities = qualities;
  result.quality = String(data.rate);
  // 请求了更高档位（数字更小）却拿到更低档，说明该档位有账号门槛
  const requestedRate = opts.rate === undefined || opts.rate === '' ? -1 : Number(opts.rate);
  result.qualityLocked = requestedRate >= 0 && requestedRate < Number(data.rate);
  if (result.qualityLocked) {
    const want = qualities.find((q) => q.rate === requestedRate)?.name || requestedRate;
    const got = qualities.find((q) => q.rate === Number(data.rate))?.name || data.rate;
    result.qualityNote = `斗鱼只下发了「${got}」，「${want}」需要登录斗鱼账号`;
  }
  return result;
}

function streamUrl(data) {
  return `${data.rtmp_url}/${data.rtmp_live}`.replace(/^http:\/\//, 'https://');
}

async function loadAlternates(roomId, rate, base, cdns) {
  // 用实际下发的画质，避免主线路已经回退，备用却仍然请求不可用的档位。
  const lines = await Promise.all(cdns.map(async (c, i) => {
    try {
      const alt = await getStream(roomId, { rate, cdn: c.cdn, timeout: 2500 });
      if (!alt.rtmp_url || !alt.rtmp_live) return null;
      return { name: `${c.name} · FLV`, type: 'flv', url: streamUrl(alt), rate: alt.rate, lineIndex: i + 1 };
    } catch {
      return null;
    }
  }));
  const seen = new Set([base]);
  return lines.filter(line => {
    if (!line || seen.has(line.url)) return false;
    seen.add(line.url);
    return true;
  });
}
