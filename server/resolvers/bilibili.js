// 哔哩哔哩直播解析：官方 Web 接口。getInfoByRoom / playurl 有 -352 风控，
// 需要先用 finger/spi 拿 buvid3 设备指纹，带 cookie 就不需要登录。
import { records } from './contract.js';
import { assertRoom } from '../lib/room-identity.js';
import { CookieJar, getJSON, UAS } from '../lib/http.js';
import { currentSignal, onSessionChange } from '../lib/session.js';
import { applyAccount } from '../accounts.js';

const QN_NAME = {
  30000: '杜比',
  20000: '4K',
  10000: '原画',
  401: '蓝光',
  400: '蓝光',
  250: '超清',
  150: '高清',
  80: '流畅',
};

const REFERER = 'https://live.bilibili.com/';
let jar = new CookieJar();
onSessionChange(platform => {
  if (platform !== 'bilibili') return;
  jar = new CookieJar();
  sessionReady = null;
});
let sessionReady = null;

export const meta = { id: 'bilibili', name: '哔哩哔哩', color: '#fb7299' };

async function ensureSession() {
  if (!sessionReady) {
    sessionReady = (async () => {
      try {
        const spi = await getJSON('https://api.bilibili.com/x/frontend/finger/spi', { jar });
        if (spi?.data?.b_3) jar.set('bilibili.com', 'buvid3', spi.data.b_3);
        if (spi?.data?.b_4) jar.set('bilibili.com', 'buvid4', spi.data.b_4);
      } catch {
        /* 指纹拿不到时仍尝试直接请求 */
      }
    })();
  }
  return sessionReady;
}

export async function resolve(roomId, opts = {}) {
  await ensureSession();
  // 每次都重新灌一次：用户可能刚在桌面端登录，下一次解析就该生效
  applyAccount('bilibili', jar);
  const headers = { Referer: REFERER };

  const init = await getJSON(
    `https://api.live.bilibili.com/room/v1/Room/room_init?id=${encodeURIComponent(roomId)}`,
    { jar, headers },
  );
  if (!init) throw new Error('B 站接口响应为空');
  if (init.code !== 0) throw new Error(`房间不存在：${init.message || init.msg}`);
  const realId = init.data?.room_id;
  if (!realId) throw Object.assign(Error('房间信息不完整'), { code: 'UNKNOWN_STATUS', retryable: false });

  const info = await getJSON(
    `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${realId}`,
    { jar, headers },
  );
  if (!info) throw new Error('B 站接口响应为空');
  if (info.code !== 0) throw new Error(`房间信息获取失败：${info.message || info.code}`);
  const ri = info.data || {};
  assertRoom('bilibili', roomId, realId, ri.short_id);
  if (ri.room_id != null) assertRoom('bilibili', realId, ri.room_id);
  if (![0, 1, 2].includes(ri.live_status)) {
    throw Object.assign(Error('B 站开播状态未知'), { code: 'UNKNOWN_STATUS', retryable: false });
  }

  // 主播资料与取流互不依赖，进房时并行请求。
  const master = ri.uid ? getJSON(
    `https://api.live.bilibili.com/live_user/v1/Master/info?uid=${ri.uid}`,
    { jar, headers },
  ).catch(() => null) : null;

  const result = {
    platform: 'bilibili',
    roomId: String(ri.room_id || realId),
    shortId: String(ri.short_id || ''),
    title: ri.title || '',
    anchor: '',
    avatar: '',
    cover: ri.user_cover || ri.keyframe || '',
    online: Number(ri.online || 0),
    live: ri.live_status === 1,
    area: [ri.parent_area_name, ri.area_name].filter(Boolean).join(' · '),
    intro: ri.description || '',
    streams: [],
  };
  const [profile] = await Promise.all([
    master,
    result.live && !opts.metadataOnly ? resolveStreams(result, realId, opts, headers) : null,
  ]);
  result.anchor = profile?.data?.info?.uname || '';
  result.avatar = profile?.data?.info?.face || '';
  return result;
}

async function resolveStreams(result, realId, opts, headers) {
  const qn = Number(opts.qn) || 10000;
  const play = await getJSON(
    'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo' +
      `?room_id=${realId}&protocol=0,1&format=0,1,2&codec=0&qn=${qn}` +
      '&platform=web&ptype=8&dolby=5&panorama=1',
    { jar, headers },
  );

  if (!play) throw new Error('B 站接口响应为空');
  if (play.code !== 0) throw new Error(`取流失败：${play.message || play.code}`);
  if (play.data?.room_id != null) assertRoom('bilibili', realId, play.data.room_id);
  if (![0, 1, 2].includes(play.data?.live_status)) {
    throw Object.assign(Error('B 站开播状态未知'), { code: 'UNKNOWN_STATUS', retryable: false });
  }
  if (play.data.live_status !== 1) {
    result.live = false;
    return result;
  }

  const streams = [];
  const playurl = play.data.playurl_info?.playurl;
  const formats = records(playurl?.stream);
  for (const st of formats) {
    const isHls = st.protocol_name === 'http_hls';
    for (const fmt of records(st.format)) {
      for (const codec of records(fmt.codec)) {
        // B 站每个档位会给多个 CDN 节点（url_info）。以前只用第 0 个，
        // 碰上那个节点不好就无解。这里把前 3 个都下发，作为用户**手动**可选线路
        // （不做自动切换：实测卡顿多是用户侧链路整体降速，换节点救不了）。
        if (typeof codec.base_url !== 'string' || !codec.base_url) continue;
        const nodes = records(codec.url_info).slice(0, 3);
        nodes.forEach((node, hostIndex) => {
          if (typeof node.host !== 'string' || !/^https?:\/\//i.test(node.host)) return;
          const baseName = `${QN_NAME[codec.current_qn] || codec.current_qn + 'P'} · ${isHls ? 'HLS' : 'FLV'}`;
          streams.push({
            name: hostIndex ? `${baseName} · 线路${hostIndex + 1}` : baseName,
            type: isHls ? 'hls' : 'flv',
            url: node.host + codec.base_url + (node.extra || ''),
            qn: codec.current_qn,
            codec: codec.codec_name,
            format: fmt.format_name,
            hostIndex,
          });
        });
      }
    }
  }

  // 房间支持的清晰度来自 accept_qn，中文名来自 g_qn_desc。
  // 未登录时 B 站会把 current_qn 压到 250，accept_qn 仍然列出原画——正好用来说明「登录后可选」。
  const qnDesc = new Map(records(playurl?.g_qn_desc).map((q) => [Number(q.qn), q.desc]));
  const accepted = new Set();
  let currentQn = 0;
  for (const st of formats) {
    for (const fmt of records(st.format)) {
      for (const codec of records(fmt.codec)) {
        if (Array.isArray(codec.accept_qn)) {
          for (const qn of codec.accept_qn) if (Number.isFinite(qn)) accepted.add(qn);
        }
        currentQn = Math.max(currentQn, Number(codec.current_qn) || 0);
      }
    }
  }

  // 没显式指定时服务端按 10000 请求，判断降级要以 10000 作基准
  const requestedQn = Number(opts.qn) || 10000;
  const qualities = [...accepted]
    .sort((a, b) => b - a)
    .map((qn) => ({ id: String(qn), name: qnDesc.get(qn) || `${qn}P`, qn }));

  // 手动选择保存探测前的索引，避免下一次节点响应顺序变化时选错线路。
  const ranked = rankStreams(streams).map((stream, lineIndex) => ({ ...stream, lineIndex }));
  result.streams = await verifyNodes(ranked);
  result.qualities = qualities;
  result.quality = String(currentQn);
  // 请求了更高的档位却被降级，说明该档位需要登录（B 站直播原画/蓝光账号门槛）
  result.qualityLocked = requestedQn > 0 && requestedQn > currentQn;
  if (result.qualityLocked) {
    result.qualityNote = `B 站只下发了「${qnDesc.get(currentQn) || currentQn}」，登录后可解锁更高清晰度`;
  }
  return result;
}

/**
 * 优先 AVC+FLV，其次 AVC+HLS；码率从高到低，同组合去重。
 * 用 FLV 而不是 HLS：B 站直播的 HLS 分片很短，hls.js 得不停拉清单+分片，
 * 实测 60 秒内停顿 10 次（缓冲甚至出现负值）；同房间换 FLV 后只有 1 次、
 * 缓冲能长到几十秒。直播场景下长连接的 FLV 明显更稳。
 */
function rankStreams(list) {
  const score = (s) => (s.codec === 'avc' ? 100 : 0) + (s.type === 'flv' ? 30 : 0) + (s.format === 'fmp4' ? 5 : 0);
  const sorted = [...list].sort((a, b) => b.qn - a.qn || score(b) - score(a));
  const seen = new Set();
  const out = [];
  for (const s of sorted) {
    const key = `${s.qn}|${s.type}|${s.codec}|${s.hostIndex || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.slice(0, 12);
}

async function probeNode(stream, signal) {
  const session = currentSignal();
  const res = await fetch(stream.url, {
    headers: {
      'User-Agent': UAS.web,
      Referer: REFERER,
      Origin: 'https://live.bilibili.com',
      Accept: '*/*',
    },
    redirect: 'follow',
    signal: session ? AbortSignal.any([signal, session]) : signal,
  });
  if (!res.ok || !res.body) {
    res.body?.cancel().catch(() => {});
    throw Error('节点不可用');
  }
  const reader = res.body.getReader();
  try {
    const first = await reader.read();
    if (first.done || !first.value?.length) throw Error('节点无数据');
    return stream;
  } finally {
    reader.cancel().catch(() => {});
  }
}

// 各档同时探测。同一档内首块先到的节点胜出，低档不能抢占正常的高档。
async function verifyNodes(streams) {
  const flv = streams.filter(s => s.type === 'flv').slice(0, 6);
  if (flv.length < 2) return streams;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  const groups = new Map();
  for (const s of flv) {
    const key = `${s.qn}|${s.codec}|${s.format}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const dead = new Set();
  const probes = [...groups.values()].map(group => {
    const attempts = group.map(s => probeNode(s, controller.signal).catch(err => {
      if (!controller.signal.aborted) dead.add(s);
      throw err;
    }));
    return { group, first: Promise.any(attempts).catch(() => null) };
  });
  const ranked = [...streams];
  try {
    for (const { group, first } of probes) {
      const winner = await first;
      if (!winner) {
        for (const s of group) dead.add(s);
        continue;
      }
      ranked.splice(ranked.indexOf(winner), 1);
      ranked.splice(streams.indexOf(group[0]), 0, winner);
      break;
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const failed = ranked.filter(s => dead.has(s)).map(s => ({ ...s, unavailable: true }));
  return [...ranked.filter(s => !dead.has(s)), ...failed];
}
