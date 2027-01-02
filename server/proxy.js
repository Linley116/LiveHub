// 直播流代理：解决 Referer/CORS 限制，并把 m3u8 里的分片地址改写成走本代理。
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { sessionSignal } from './lib/session.js';
import { trace } from './lib/trace.js';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 只代理这些平台的 CDN，避免变成开放代理。 */
const ALLOW = [
  /(^|\.)bilivideo\.com$/, /(^|\.)bilivideo\.cn$/, /(^|\.)hdslb\.com$/, /(^|\.)bilibili\.com$/,
  /(^|\.)huya\.com$/, /(^|\.)huyacdn\.com$/, /(^|\.)msstatic\.com$/, /(^|\.)huya\.cc$/,
  /(^|\.)douyucdn\.cn$/, /(^|\.)douyucdn2\.cn$/, /(^|\.)douyucdn\.com$/, /(^|\.)douyu\.com$/,
  /(^|\.)douyinliving\.com$/,
  /(^|\.)douyin\.com$/, /(^|\.)douyinvod\.com$/, /(^|\.)douyincdn\.com$/, /(^|\.)douyinpic\.com$/,
  /(^|\.)volccdn\.com$/, /(^|\.)ibytedtos\.com$/, /(^|\.)zjcdn\.com$/, /(^|\.)byteimg\.com$/,
  /(^|\.)bytecdn\.cn$/, /(^|\.)douyinstatic\.com$/, /(^|\.)amemv\.com$/, /(^|\.)bytednsdoc\.com$/,
];

const REFERER = {
  bilibili: 'https://live.bilibili.com/',
  huya: 'https://www.huya.com/',
  douyu: 'https://www.douyu.com/',
  douyin: 'https://live.douyin.com/',
};

function hostAllowed(hostname) {
  return ALLOW.some((re) => re.test(hostname));
}

// 抖音部分主列表将子列表和分片委托给共享 CDN。只接受当前会话的
// 播放列表实际列出的地址，避免把整个共享域名加入通用代理白名单。
const douyinHlsTargets = new WeakMap();
function rememberDouyinHls(signal, url) {
  if (!/^[a-f0-9]{32}\.livehwc4\.com$/.test(url.hostname) ||
      !/^https?:$/.test(url.protocol) || url.port || url.username || url.password ||
      !/^\/pull-hls-[a-z0-9-]+\.douyincdn\.com\/media\/[^/]+\.(m3u8|ts)$/.test(url.pathname)) return;
  let targets = douyinHlsTargets.get(signal);
  if (!targets) {
    targets = new Set();
    douyinHlsTargets.set(signal, targets);
  }
  targets.delete(url.href);
  targets.add(url.href);
  if (targets.size > 128) targets.delete(targets.values().next().value);
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** 私有/保留网段，禁止代理过去（防 SSRF） */
function isPrivateIPv4(host) {
  const m = IPV4.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * 抖音的 HLS 变体列表会把域名改成裸 IP（如 http://140.150.1.48/pull-hls-h1.douyincdn.com/...）。
 * 对这种情况需要额外放行，但要求路径里仍然带着已知 CDN 域名，且 IP 不属于内网段。
 */
function ipHostAllowed(url) {
  if (!IPV4.test(url.hostname) || isPrivateIPv4(url.hostname)) return false;
  const tail = url.pathname + url.search;
  return /douyincdn\.com|douyin\.com|douyinvod\.com|bilivideo\.com|hdslb\.com|douyucdn\.cn|huya\.com/.test(tail);
}

function encodeTarget(url) {
  return encodeURIComponent(url);
}

const revisions = new WeakMap();
function playbackRevision(platform) {
  const signal = sessionSignal(platform);
  if (!revisions.has(signal)) revisions.set(signal, randomUUID());
  return revisions.get(signal);
}

export function proxyURL(platform, url, extra) {
  let out = `/api/proxy?p=${platform}&u=${encodeTarget(url)}`;
  if (!extra?.image) out += '&v=' + playbackRevision(platform);
  if (extra?.image) out += '&img=1';
  if (extra?.hasBackup) out += '&backup=1';
  if (extra?.room) out += `&r=${encodeURIComponent(extra.room)}`;
  if (extra?.name) out += `&n=${encodeURIComponent(extra.name)}`;
  // 画质档位：断流重新解析时要按同一档位取，否则会悄悄换成原画/低清
  if (extra?.q !== undefined && extra?.q !== null && extra?.q !== '') out += `&b=${encodeURIComponent(extra.q)}`;
  return out;
}

// 小图读完后再发给浏览器，避免已经输出半张图片时无法切换请求。
async function loadPicture(url, headers, request, signal) {
  signal.throwIfAborted();
  const expires = Number(url.searchParams.get('x-expires'));
  if (expires > 0 && expires * 1000 <= Date.now()) return new Response(null, { status: 410 });
  const response = await request(url.href, { headers, redirect: 'error', signal });
  const size = Number(response.headers.get('content-length'));
  if (response.status !== 200 || !response.body || !/^image\//i.test(response.headers.get('content-type')) ||
      !(size > 0 && size <= 2 * 1024 * 1024) || response.headers.has('content-encoding')) return response;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== size) throw new TypeError('图片传输不完整');
  return new Response(bytes, { headers: response.headers });
}

async function requestPicture(url, headers, client, hasBackup, chromium) {
  // 主图有官方备用地址时让前端换图，不重复下载同一个地址。
  if (hasBackup || !chromium) {
    return loadPicture(url, headers, fetch, AbortSignal.any([client, AbortSignal.timeout(hasBackup ? 6000 : 20000)]));
  }
  // 单地址图片先走一条路径，慢请求保留原有进度。任一返回 HTTP 响应即停止另一条，
  // 包括明确拒绝或限流。正常快速加载只发一次，离开页面会同时取消。
  const signed = url.searchParams.has('x-expires');
  const requests = signed ? [chromium, fetch] : [fetch, chromium];
  const controllers = requests.map(() => new AbortController());
  const deadline = AbortSignal.timeout(signed ? 20000 : 12000);
  const attempts = requests.map(async (request, index) => {
    const signal = AbortSignal.any([client, controllers[index].signal, deadline]);
    if (index) await delay(signed ? 3000 : 1200, undefined, { signal });
    const response = await loadPicture(url, headers, request, signal);
    return { response, index };
  });
  const winner = await Promise.any(attempts);
  controllers[1 - winner.index].abort();
  return winner.response;
}

/**
 * 代理入口。
 * 直播流是长连接，客户端切清晰度/关页面时上游会被中断，undici 抛 `TypeError: terminated`；
 * Express 不会自动捕获 async 异常，不兜住就会变成未捕获异常把主进程弹崩。
 */
export async function proxyHandler(req, res, opts = {}) {
  try {
    await handleProxy(req, res, opts);
  } catch (err) {
    const reason = err.cause?.message || err.message || '未知错误';
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(502).send(`proxy error: ${reason}`);
  }
}

async function handleProxy(req, res, opts = {}) {
  const platform = String(req.query.p || '');
  const target = String(req.query.u || '');
  const roomId = String(req.query.r || '');
  const streamName = String(req.query.n || '');
  const quality = req.query.b === undefined ? '' : String(req.query.b);
  if (req.query.v && (!Object.hasOwn(REFERER, platform) || req.query.v !== playbackRevision(platform))) {
    return res.status(410).end();
  }
  if (!target) return res.status(400).send('missing u');

  let url;
  try {
    url = new URL(target);
  } catch {
    return res.status(400).send('bad u');
  }
  if (!/^https?:$/.test(url.protocol)) return res.status(400).send('bad protocol');
  const session = req.query.v ? sessionSignal(platform) : null;
  const delegated = platform === 'douyin' && session && douyinHlsTargets.get(session)?.has(url.href);
  // 长播时子列表会持续复用，不能被滚动更新的分片逐出。
  if (delegated) rememberDouyinHls(session, url);
  if (!delegated && !hostAllowed(url.hostname) && !ipHostAllowed(url)) {
    return res.status(403).send(`host not allowed: ${url.hostname}`);
  }

  const headers = {
    'User-Agent': UA,
    Referer: REFERER[platform] || 'https://live.bilibili.com/',
    Origin: (REFERER[platform] || '').replace(/\/$/, ''),
    'Accept': '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  const picture = platform === 'douyin' && /(^|\.)douyinpic\.com$/.test(url.hostname) && !roomId;
  if (picture) {
    const expires = Number(url.searchParams.get('x-expires'));
    if (expires > 0 && expires * 1000 <= Date.now()) return res.status(410).end();
    // 图片请求与普通 img 一致，保留防盗链 Referer。
    delete headers.Origin;
  }
  if (req.headers.range) headers.Range = req.headers.range;

  // 从请求发起时就监听客户端离开，连首包还没来的切台也要中断。
  const client = new AbortController();
  // 目录图片不随观看会话切换。普通图片从发起到传完共用 12 秒，
  // 与无签名抖音图片的预算一致。抖音专用请求沿用其签名和备用地址策略。
  const timedImage = req.query.img === '1' && !roomId && !picture;
  const imageTimer = timedImage ? setTimeout(() => {
    client.abort(new DOMException('图片请求超时', 'TimeoutError'));
  }, 12000) : null;
  imageTimer?.unref();
  const stop = () => { client.abort(); res.destroy(); };
  session?.addEventListener('abort', stop, { once: true });
  res.once('close', () => {
    if (imageTimer) clearTimeout(imageTimer);
    session?.removeEventListener('abort', stop);
    client.abort();
  });
  let upstream;
  try {
    upstream = picture
      ? await requestPicture(url, headers, client.signal, req.query.backup === '1', opts.fetchPicture)
      : await fetch(url.href, { headers, redirect: delegated ? 'error' : 'follow', signal: client.signal });
  } catch (err) {
    if (res.destroyed || res.writableEnded) return;
    if (timedImage && client.signal.reason?.name === 'TimeoutError') {
      return res.status(504).send('image timeout');
    }
    const reason = err.cause?.message || err.message || '未知网络错误';
    const code = err.cause?.code ? ` (${err.cause.code})` : '';
    return res.status(502).send(`upstream error: ${reason}${code}`);
  }

  if (!upstream.ok && upstream.status !== 206) {
    client.abort();
    console.error(
      `[proxy] ${platform} ${upstream.status} ${url.hostname}${url.pathname.slice(0, 60)}`,
      upstream.status === 403 ? '（多为签名过期，前端重连应绕过解析缓存）' : '',
    );
    res.status(upstream.status);
    res.set('Access-Control-Allow-Origin', '*');
    return res.send(`upstream ${upstream.status}`);
  }

  const ctype = upstream.headers.get('content-type') || '';
  const isPlaylist =
    /mpegurl|x-mpegURL/i.test(ctype) || url.pathname.endsWith('.m3u8') || /\.m3u8$/i.test(url.pathname + url.search);

  res.set('Access-Control-Allow-Origin', '*');
  // 只在客户端短暂复用成功的图片响应，签名到期前失效。直播流仍禁止缓存。
  const expires = Number(url.searchParams.get('x-expires'));
  const ttl = expires > 0 ? Math.min(300, Math.floor(expires - Date.now() / 1000)) : 300;
  // 目录图片仅在浏览器私有缓存中短暂复用。其他平台带查询参数的签名规则未知。
  const catalogImage = req.query.img === '1' && !roomId && !url.search && !upstream.redirected &&
    ['huya', 'douyu', 'bilibili'].includes(platform) && hostAllowed(url.hostname);
  const policy = upstream.headers.get('cache-control') || '';
  const maxAge = policy.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)/i);
  const remaining = Number(maxAge?.[1] ?? Infinity) - Number(upstream.headers.get('age') || 0);
  const seconds = Math.floor(Math.min(picture ? ttl : 60, remaining));
  const cacheImage = (picture || catalogImage) && !req.headers.range && !isPlaylist &&
    !/no-store|no-cache/i.test(policy) && upstream.status === 200 && /^image\/(png|jpe?g|webp|avif|gif)(;|$)/i.test(ctype);
  res.set('Cache-Control', cacheImage && seconds > 0 ? `private, max-age=${seconds}` : 'no-store');

  if (isPlaylist) {
    let text;
    try {
      text = await upstream.text();
    } catch (err) {
      // 上游播放列表读到一半断开：客户端多半已经切走了，直接收尾
      res.destroy();
      return;
    }
    if (client.signal.aborted) return;
    const trustedHls = platform === 'douyin' && (delegated || url.hostname.endsWith('.douyincdn.com'));
    const rewritten = rewritePlaylist(text, url, platform, trustedHls ? session : null);
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    return res.send(rewritten);
  }

  const isFlv = /x-flv|flv/i.test(ctype) || /\.flv(\?|$)/i.test(url.pathname + url.search);
  if (isFlv) {
    // 虎牙等 CDN 的地址是一次性签名，重连/换线前必须重新解析；解析逻辑在 index.js 里，注入进来避免循环依赖
    const refresh =
      roomId && typeof opts.resolveFresh === 'function'
        ? () => opts.resolveFresh(platform, roomId, streamName, quality)
        : null;
    return streamFlv({ url: url.href, platform, headers, res, upstream, refresh, signal: client.signal, quality, room: roomId, line: streamName });
  }

  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = upstream.headers.get(h);
    if (v) res.set(h, v);
  }
  res.status(upstream.status);

  if (!upstream.body) return res.end();
  try {
    await pipeline(Readable.fromWeb(upstream.body), res, timedImage ? { signal: client.signal } : {});
  } catch {
    res.destroy();
  }
}

/**
 * FLV 直播流专用转发：抖动缓冲 + 多连接时间轴对齐。
 *
 * 三个问题一起解决：
 * 1. 虎牙这类 CDN 会在约 127 秒后主动掐断 FLV 连接。等它断了再去重连，中间的空档
 *    （DNS/TLS/跳转/首包，几百毫秒到几秒）会原样传导成播放器缓冲耗尽 → 卡一下。
 *    做法：连接活到一定年纪就提前把下一条建好当「备用连接」，主连接一断立刻顶上，
 *    空档为零。太早浪费带宽、太晚来不及，所以预热时机是观察出来的——第一次断流活
 *    了多少秒，下一轮就提前 FLV_WARMUP_LOOKAHEAD_MS 准备。
 * 2. 新连接和老连接的时间轴对不上（CDN 会把直播边缘往回放几百毫秒甚至几秒，重连后
 *    也可能换一条从 0 开始的时间轴）。这里按 FLV tag 解析出时间戳，把新一段整体平移
 *    到老一段之后，重叠部分按时间戳丢掉。客户端看到的始终是一条连续单调的时间轴，
 *    不会触发重缓冲。
 * 3. 抖音/CDN 的数据是爆发式下发，忽快忽慢。稳态每块数据延迟 FLV_JITTER_MS 再转发，
 *    相当于在服务端放一个抖动缓冲，上游短暂停顿不会立刻传导到播放器。
 *
 * 只作用于 FLV（四个平台现在都走 FLV）；HLS 的分片是短文件，走原逻辑。
 */
const DEFAULT_FLV_JITTER_MS = 800;
const FLV_JITTER_MS = Number(process.env.LIVEHUB_FLV_JITTER_MS ?? DEFAULT_FLV_JITTER_MS);
const FLV_MAX_QUEUE = 24 * 1024 * 1024;
const FLV_MAX_FAILURES = 6;
const FLV_MAX_SILENT = 8;
/** 换线比预判的断流点提前多久 */
const FLV_ROTATE_LOOKAHEAD_MS = Number(process.env.LIVEHUB_FLV_LOOKAHEAD_MS ?? 15000);
/** 上游静默判定：连接活着但一个 tag 都不来多久算挂死。
 * 斗鱼 xp2p、虎牙 CDN 都出现过「连接保持、数据停了」的状态——
 * 只记日志没用，必须掐掉重连，否则客户端缓冲一定被耗干。 */
const FLV_SILENT_KILL_MS = Number(process.env.LIVEHUB_FLV_SILENT_MS ?? 4000);
/** 换线时机的下限，太早换等于白折腾 */
const FLV_ROTATE_MIN_AGE_MS = 20000;
/**
 * 各平台默认的换线时机：虎牙实测服务端在 120 秒左右掐断，留出 20 秒余量。
 * 0 表示不主动换线——只有真的观察到断流之后，才按学到的寿命去提前换。
 */
const FLV_ROTATE_BY_PLATFORM = { huya: 100000 };

/**
 * FLV tag 还原器：上游按任意大小分块下发，这里拼回一个个完整 tag。
 * 只有拆出 tag 才读得到时间戳，而时间戳是对齐多连接时间轴的唯一依据。
 */
export class FlvTagSplitter {
  constructor(onHeader) {
    this.buf = Buffer.alloc(0);
    this.headered = false;
    this.onHeader = onHeader || null;
  }

  push(chunk) {
    const tags = [];
    // 已知长度的跨块 tag 只分配一次，避免每来一个小块都复制此前的整段视频。
    if (this.pending) {
      const n = Math.min(chunk.length, this.pending.length - this.offset);
      chunk.copy(this.pending, this.offset, 0, n);
      this.offset += n;
      if (this.offset < this.pending.length) return tags;
      tags.push(this.decode(this.pending));
      this.pending = null;
      chunk = chunk.subarray(n);
    }
    // 此时残留部分最多只有 12 字节（未读完的文件头或 tag 头）。
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

    // 连接开头是 9 字节 FLV 文件头 + 4 字节 PreviousTagSize0，整个响应只给客户端发一次
    if (!this.headered) {
      if (this.buf.length < 13) return tags;
      if (this.buf.subarray(0, 3).toString('latin1') === 'FLV') {
        if (this.onHeader) this.onHeader(this.buf.subarray(0, 13));
        this.buf = this.buf.subarray(13);
      }
      this.headered = true;
    }

    for (;;) {
      if (this.buf.length < 11) break;
      const type = this.buf[0];
      if (type !== 8 && type !== 9 && type !== 18) {
        // 字节错位：往前找一个像 tag 头的起点，别把整条流丢掉
        let i = 1;
        while (i < this.buf.length && this.buf[i] !== 8 && this.buf[i] !== 9 && this.buf[i] !== 18) i += 1;
        this.buf = this.buf.subarray(i);
        continue;
      }
      const size = (this.buf[1] << 16) | (this.buf[2] << 8) | this.buf[3];
      if (size > 8 * 1024 * 1024) { this.buf = this.buf.subarray(1); continue; }
      const total = 11 + size + 4;
      if (this.buf.length < total) {
        this.pending = Buffer.allocUnsafe(total);
        this.offset = this.buf.copy(this.pending);
        this.buf = Buffer.alloc(0);
        break;
      }
      tags.push(this.decode(this.buf.subarray(0, total)));
      this.buf = this.buf.subarray(total);
    }
    return tags;
  }

  decode(buf) {
    return { type: buf[0], ts: tagTime(buf), buf };
  }
}

/** 改写 tag 时间戳：FLV tag 头第 5~8 字节（低 24 位 + 高 8 位），长度字段不受影响 */
function retag(buf, ts) {
  const out = Buffer.from(buf);
  out[4] = (ts >>> 16) & 0xff;
  out[5] = (ts >>> 8) & 0xff;
  out[6] = ts & 0xff;
  out[7] = (ts >>> 24) & 0xff;
  return out;
}

// FLV 的 11 字节 tag 头之后是编码标识，末尾 4 字节是 PreviousTagSize。
function isSequenceHeader({ type, buf }) {
  if (buf.length < 17) return false;
  const format = buf[11];
  if (type === 8) return (format >>> 4) === 10 && buf[12] === 0; // AAC
  if (type !== 9) return false;
  const codec = format & 0x0f;
  if (format & 0x80) return codec === 0; // Enhanced FLV 的低四位是 PacketType
  return (codec === 7 || codec === 12) && buf[12] === 0; // AVC / HEVC
}

/**
 * 把多段上游连接拼成一条连续时间轴。
 * 每段连接有自己的 seg（baseIn/baseOut），新段的第一个有效媒体帧决定平移量，
 * 落在老段时间轴里的重复内容按时间戳丢掉。
 */
export class FlvTimeline {
  constructor() {
    this.lastIn = -1;
    this.lastOut = -1;
    this.scriptSent = false;
    this.dropped = 0;
  }

  segment(platform) {
    return { baseIn: null, baseOut: null, platform };
  }

  /** 返回要写给客户端的字节；null 表示这条该丢 */
  accept(seg, tag) {
    if (tag.type === 18) {
      if (this.scriptSent) { this.dropped += 1; return null; }
      this.scriptSent = true;
    }
    // FLV 重连时可能重发时间戳为 0 的配置包。拿它做基准会把整个上游时钟
    // 再加一遍，导致 AAC 重封装尝试填补巨量静音帧。保留配置但不推动时钟。
    if (tag.type === 18 || isSequenceHeader(tag)) {
      return this.lastOut < 0 || tag.ts === this.lastOut ? tag.buf : retag(tag.buf, this.lastOut);
    }

    // 上游时间轴整体回退（部分 CDN 重连后从 0 开始计时）
    if (seg.baseIn !== null && tag.ts + 5000 < seg.baseIn) {
      seg.baseIn = null;
      seg.baseOut = null;
    }

    if (seg.baseIn === null) {
      // 虎牙断流后 CDN 会突发补送数秒旧数据。区分媒体跨度和实际等待，
      // 仅在原时钟已足够长、且未归零时扩大去重范围，避免把重播当作新缓冲。
      const overlap = this.lastIn - tag.ts;
      if (seg.platform === 'huya' && seg.catchUpUntil == null) {
        seg.catchUpUntil = this.lastIn > 15000 && overlap > 1500 && overlap <= 15000
          ? Date.now() + 1500 : 0;
      }
      if (overlap >= 0 && (overlap <= 1500 ||
          (overlap <= 15000 && seg.catchUpUntil && Date.now() < seg.catchUpUntil))) {
        this.dropped += 1;
        return null;
      }
      seg.baseIn = tag.ts;
      seg.baseOut = this.lastOut < 0 ? tag.ts : this.lastOut + 1;
    }

    const outTs = seg.baseOut + (tag.ts - seg.baseIn);
    // 换线瞬间老连接可能还会漏进来几条（取消是异步的）：只要落在已播位置之后
    // 就已经被新连接替代了，直接丢，避免时间轴倒退
    if (outTs < this.lastOut) { this.dropped += 1; return null; }
    // 时间轴归零后，下一次重连也要按当前段的输入时钟去重。
    this.lastIn = tag.ts;
    this.lastOut = outTs;
    return outTs === tag.ts ? tag.buf : retag(tag.buf, outTs);
  }
}

// 虎牙部分 960×544 AVC 流自报 24 fps，实测却是约 30 fps，常见长短帧交替。
// 只认 FLV onMetaData 中的 AMF0 数值字段。缺少尺寸时保持原样。
function amfNumber(name, value) {
  const field = Buffer.alloc(2 + name.length + 1 + 8);
  field.writeUInt16BE(name.length);
  field.write(name, 2);
  field.writeDoubleBE(value, 3 + name.length);
  return field;
}
const HUYA_WIDTH = amfNumber('width', 960);
const HUYA_HEIGHT = amfNumber('height', 544);
const HUYA_HD_WIDTH = amfNumber('width', 1920);
const HUYA_HD_HEIGHT = amfNumber('height', 1080);
const FRAME_MS = 1000 / 30;

function tagTime(b) {
  return b[7] * 0x1000000 + b.readUIntBE(4, 3);
}

// 虎牙 1080p AVC 有重排帧。按显示顺序识别 33/17/16/33 ms 的局部节奏，
// 只在现有抖动队列里调整两侧合成偏移，不改解码时间、音频或帧顺序。
class HuyaPresentationClock {
  frames = [];
  shifts = new WeakMap();

  observe(buf) {
    if (buf[0] !== 9) return;
    const frames = this.frames;
    if (buf.length <= 20 || (buf[11] !== 0x17 && buf[11] !== 0x27) ||
        buf[12] !== 1 || frames.length >= 32) {
      frames.length = 0;
      return;
    }
    const dts = tagTime(buf);
    const cts = buf.readIntBE(13, 3);
    if (cts < 0 || cts > 400) {
      frames.length = 0;
      return;
    }
    const pts = dts + cts;
    const index = frames.findIndex(frame => frame.pts > pts);
    frames.splice(index < 0 ? frames.length : index, 0, { pts, dts, cts, buf });

    // 等解码时钟越过整个窗口，避免迟来的 B 帧改变相邻关系。
    while (frames.length >= 5 && frames[4].pts < dts) {
      const [a, b, c, d, e] = frames;
      if (b.pts - a.pts >= 32 && b.pts - a.pts <= 35 &&
          c.pts - b.pts >= 16 && c.pts - b.pts <= 17 &&
          d.pts - c.pts >= 16 && d.pts - c.pts <= 17 &&
          e.pts - d.pts >= 32 && e.pts - d.pts <= 35 &&
          // 不绑定具体的合成偏移值。窗口内必须确实存在显示顺序重排。
          !this.shifts.has(a.buf) && b.cts >= 8 && d.cts <= 392 &&
          (a.dts > b.dts || b.dts > c.dts || c.dts > d.dts || d.dts > e.dts)) {
        this.shifts.set(b.buf, -8);
        this.shifts.set(d.buf, 8);
      }
      frames.shift();
    }
  }

  write(buf) {
    if (buf[0] !== 9) return buf;
    // 队列不足时按时发包，后续不能回头校正已经写出的帧。
    if (this.frames.some(frame => frame.buf === buf)) this.frames.length = 0;
    const shift = this.shifts.get(buf);
    if (!shift) return buf;
    const out = Buffer.from(buf);
    out.writeIntBE(buf.readIntBE(13, 3) + shift, 13, 3);
    return out;
  }
}

export class HuyaFrameClock {
  static fromMetadata(buf, quality) {
    if (buf[0] !== 18 || !buf.includes('onMetaData')) return null;
    if (quality === '4000' && buf.includes(HUYA_HD_WIDTH) && buf.includes(HUYA_HD_HEIGHT)) return new HuyaPresentationClock();
    if (!buf.includes(HUYA_WIDTH) || !buf.includes(HUYA_HEIGHT)) return null;
    return new HuyaFrameClock();
  }

  last = -1;
  lastVideo = -1;
  anchor = null;
  count = 0;
  active = false;
  jitter = 0;
  clock = 0;

  // 复用代理已有的抖动队列，仅查看下一条的边界，不等待新数据。
  write(buf, next) {
    const raw = tagTime(buf);
    const previous = this.last;
    this.last = raw;
    if (buf[0] !== 9) return buf;
    const previousVideo = this.lastVideo;
    this.lastVideo = raw;
    if (buf.length <= 20 || (buf[11] !== 0x17 && buf[11] !== 0x27) ||
        buf[12] !== 1 || buf.readUIntBE(13, 3) !== 0) {
      this.anchor = null;
      this.active = false;
      return buf;
    }

    // 跳点或编码配置变化后重新观察。每秒按真实跨度复核帧率和抖动。
    const error = raw - (this.clock + FRAME_MS);
    if (this.anchor === null || Math.abs(error) > 24) {
      this.clock = this.anchor = raw;
      this.count = this.jitter = 0;
      this.active = false;
      return buf;
    }
    // 预测值占 88%，本帧实测值占 12%。只平滑局部抖动，不固定整段帧率。
    this.clock = raw - error * 0.88;
    if (Math.abs(error) >= 6) this.jitter++;
    if (++this.count === 30) {
      this.active = Math.abs(raw - this.anchor - 1000) <= 22 && this.jitter >= 3;
      this.anchor = raw;
      this.count = this.jitter = 0;
    }
    if (!this.active) return buf;

    // 不跨相邻包、不碰音频，校正相对原始时间始终有界，避免累计漂移。
    const lower = Math.max(previousVideo + 1, previous, raw - 10);
    const boundary = next ? tagTime(next) - (next[0] === 9 ? 1 : 0) : raw;
    const upper = Math.min(boundary, raw + 10);
    if (lower > raw || upper < raw) return buf;
    const ts = Math.min(upper, Math.max(lower, Math.round(this.clock)));
    this.last = this.lastVideo = ts;
    return ts === raw ? buf : retag(buf, ts);
  }
}

// 有些 CDN 首次会集中下发数秒历史数据。只有从关键帧起音视频均已连续
// 到达阈值时才提前发出首段，余下数据仍按原到达时间排队。
// 抖音首批常不足 4 秒。连续 2 秒才释放前 1.5 秒，覆盖稳态 800 ms 的等待。
export class FlvStartup {
  constructor(platform) {
    this.requiredMs = platform === 'douyin' ? 2000 : 4000;
    this.prefixMs = platform === 'douyin' ? 1500 : 3000;
  }

  audioConfig = false;
  videoConfig = false;
  key = null;
  audio = null;
  video = null;
  prefix = 0;

  // 0 表示继续检查，-1 放弃提前放行，正值为可提前写出的队列项数。
  inspect(buf, length) {
    if (length > 1024) return -1;
    const type = buf[0];
    if (type !== 8 && type !== 9) return 0;
    const video = type === 9;
    if (buf.length < (video ? 21 : 18) ||
        (video ? buf[11] !== 0x17 && buf[11] !== 0x27 : (buf[11] >>> 4) !== 10)) return -1;
    if (buf[12] === 0) {
      if (this.key !== null) return -1;
      if (video) this.videoConfig = true;
      else this.audioConfig = true;
      return 0;
    }
    if (buf[12] !== 1 || !(video ? this.videoConfig : this.audioConfig)) return -1;
    const ts = tagTime(buf);
    if (this.key === null) {
      if (!video) return 0;
      if (buf[11] !== 0x17) return -1;
      this.key = ts;
    }
    const previous = (video ? this.video : this.audio) ?? this.key;
    if (ts < previous || ts - previous > 250) return -1;
    if (video) this.video = ts;
    else this.audio = ts;
    if (ts - this.key <= this.prefixMs) this.prefix = length;
    if (this.audio === null || Math.min(this.video, this.audio) - this.key < this.requiredMs) return 0;
    return this.prefix;
  }
}

async function streamFlv({ url, platform, headers, res, upstream, refresh, signal, quality, room = '', line = '' }) {
  for (const h of ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = upstream.headers.get(h);
    if (v) res.set(h, v);
  }
  if (!res.get('content-type')) res.set('Content-Type', 'video/x-flv');
  res.status(200);
  if (!upstream.body) return res.end();

  const tagCtx = { platform, room, line };
  const log = (event, data) => trace(event, { ...tagCtx, ...data });
  log('stream_begin', { jitterMs: FLV_JITTER_MS });

  // ---- 输出侧：抖动队列 ----
  const queue = [];
  let startup = FLV_JITTER_MS === DEFAULT_FLV_JITTER_MS ? new FlvStartup(platform) : null;
  let early = 0;
  let queuedBytes = 0;
  let closed = signal.aborted;
  let lastWriteAt = Date.now();
  let blocked = false;
  let resume;
  const wake = () => {
    resume?.();
    resume = null;
  };
  // 主循环串行等待，关闭下游时立即中止退避及重签等待。
  let interrupt;
  const sleep = (ms, task) => new Promise(resolve => {
    if (closed) return resolve(null);
    const done = value => {
      if (interrupt !== done) return;
      interrupt = null;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(done, ms, null);
    interrupt = done;
    task?.then(done, () => done(null));
  });
  signal.addEventListener('abort', () => { closed = true; interrupt?.(null); wake(); }, { once: true });
  const onDrain = () => { blocked = false; wake(); };

  function pump(flush = false) {
    while (!closed && !blocked && queue.length && (flush || early > 0 || Date.now() - queue[0].at >= FLV_JITTER_MS)) {
      startup = null;
      if (early > 0) early--;
      const item = queue.shift();
      queuedBytes -= item.chunk.length;
      try {
        // write(false) 表示这一块已接收，下一块必须等 drain。
        const chunk = item.clock ? item.clock.write(item.chunk, queue[0]?.chunk) : item.chunk;
        if (!res.write(chunk)) {
          blocked = true;
          res.once('drain', onDrain);
        }
        lastWriteAt = Date.now();
      } catch {
        closed = true;
        res.destroy();
      }
    }
    if (closed || (!blocked && queuedBytes < FLV_MAX_QUEUE)) wake();
  }
  const pumpTimer = setInterval(pump, 25);

  const enqueue = (chunk, clock) => {
    clock?.observe?.(chunk);
    queue.push({ chunk, clock, at: Date.now() });
    queuedBytes += chunk.length;
    if (startup) {
      const prefix = startup.inspect(chunk, queue.length);
      if (prefix !== 0) {
        startup = null;
        early = Math.max(0, prefix);
      }
    }
  };

  // 多条连接并行，只有 active 那条的数据进抖动队列。
  const timeline = new FlvTimeline();
  const conns = new Set();
  let headerSent = false;
  let finished = false;
  let seq = 0;
  let active = null;
  // 上游活跃度：最后一次收到 tag 的时刻。给停滞看门狗用。
  let lastTagAt = Date.now();
  let everTagged = false;

  // 空档看门狗：客户端最怕的就是"服务端这边不出数据了"。
  // 记录每次空档的起止和当时的连接状态，下次再卡就能直接看出是谁的问题。
  let gapStart = 0;
  const gapWatch = setInterval(() => {
    if (closed || finished) return;
    const gap = Date.now() - lastWriteAt;
    if (gap > 2000 && !gapStart) {
      gapStart = Date.now() - gap;
      log('gap_begin', {
        conns: conns.size,
        activeAlive: !!active?.alive,
        activeId: active?.id ?? 0,
        blocked,
        queued: queuedBytes,
      });
    } else if (gap <= 2000 && gapStart) {
      log('gap_end', { ms: Date.now() - gapStart });
      gapStart = 0;
    }
  }, 500);

  // 虎牙的备用连接可能在一次 read 中越过主线若干帧。只按末尾时间戳
  // 换线会丢掉这批帧，后续 P/B 帧可能缺少解码依赖。
  let lastVideo = null;
  let lastMedia = null;
  function forward(conn, tags) {
    for (const tag of tags) {
      const buf = timeline.accept(conn.seg, tag);
      if (!buf) continue;
      if (platform === 'huya' && tag.type !== 18 && !isSequenceHeader(tag)) {
        lastMedia = tag;
        if (tag.type === 9) lastVideo = tag;
      }
      enqueue(buf, conn.clock);
    }
  }

  function bufferStandby(conn, tags) {
    if (!conn.pending || !lastVideo) return;
    for (const tag of tags) {
      if (tag.ts < lastVideo.ts || tag.type === 18 || isSequenceHeader(tag)) continue;
      // 限制高码率及异常流的预读量，超过上限放弃本次轮换。
      conn.pendingBytes += tag.buf.length;
      if (conn.pendingBytes > 2 * 1024 * 1024 || conn.pending.length >= 512) {
        conn.kill();
        return;
      }
      conn.pending.push(tag);
    }
  }

  const startConn = (body, standby = false) => {
    const conn = {
      id: ++seq,
      pending: standby && platform === 'huya' ? [] : null,
      pendingBytes: 0,
      startedAt: Date.now(),
      alive: true,
      seg: timeline.segment(platform),
      bytes: 0,
      tags: 0,
      abort: null,
    };
    const reader = body && typeof body.getReader === 'function' ? body.getReader() : null;
    if (!reader) return null;
    conns.add(conn);
    if (conn.id > 1) startup = null;
    conn.reader = reader;
    conn.lastTs = -1;

    const splitter = new FlvTagSplitter((hdr) => {
      if (!headerSent && conn === active) {
        headerSent = true;
        enqueue(Buffer.from(hdr));
      }
    });

    conn.task = (async () => {
      let why = 'done';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (closed) { why = 'client-closed'; break; }
          if (!value || !value.length) continue;
          conn.bytes += value.length;
          const tags = splitter.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!tags.length) continue;
          conn.tags += tags.length;
          conn.lastTs = tags[tags.length - 1].ts;
          // 备用连接在切换前就会收到唯一的元数据包，必须先识别尺寸。
          if (platform === 'huya') {
            const metadata = tags.find(tag => tag.type === 18);
            if (metadata) conn.clock = HuyaFrameClock.fromMetadata(metadata.buf, quality);
          }
          if (conn !== active) {
            bufferStandby(conn, tags);
            continue;
          }
          lastTagAt = Date.now();
          everTagged = true;
          silentFails = 0;
          forward(conn, tags);
          // 直接暂停上游读取，去掉原先每 8ms 轮询的第二条队列。
          if (blocked || queuedBytes >= FLV_MAX_QUEUE) {
            await new Promise(resolve => { resume = resolve; });
            lastTagAt = Date.now();
          }
        }
      } catch (err) {
        // 被服务端掐断（undici 抛 TypeError: terminated）/ 被自己 abort，都走下面统一收尾
        why = err?.cause?.code || err?.message || 'error';
      }
      conn.alive = false;
      conns.delete(conn);
      conn.endedAt ??= Date.now();
      const life = Number(((conn.endedAt - conn.startedAt) / 1000).toFixed(1));
      log('conn_end', { connId: conn.id, why, life, bytes: conn.bytes, tags: conn.tags, wasActive: conn === active });
      if (why !== 'killed') {
        console.error(
          `[flv] conn#${conn.id} 结束(${why}) 存活 ${life}s ${conn.bytes}B/${conn.tags}tag`,
        );
      }
      try { await reader.cancel(); } catch {}
    })();

    // 主动换线用：先取消 socket，任务随即退出，不会再被当成「断流」重连
    conn.kill = () => {
      conn.alive = false;
      conn.endedAt ??= Date.now();
      try { conn.abort?.(); } catch {}
      try { reader.cancel().catch(() => {}); } catch {}
    };

    return conn;
  };

  let currentUrl = url;

  const openFresh = async (target = currentUrl, standby = false) => {
    if (closed) return null;
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), 8000);
    let next;
    try {
      next = await fetch(target, { headers, redirect: 'follow', signal: AbortSignal.any([ac.signal, signal]) });
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
    if (closed || !next.ok || !next.body) {
      ac.abort();
      return null;
    }
    const conn = startConn(next.body, standby);
    if (conn) conn.abort = () => ac.abort();
    return conn;
  };

  // 备用签名：趁当前这条连接还在正常出数据时，后台预先解析好下一张地址。
  // 关键在「不 await」——平台接口可能会挂住（http helper 默认 15s 超时），
  // 如果等它返回再重连，这段时间播放器一个字节都收不到，缓冲必然见底。
  let spareUrl = null;
  let spareAt = 0;
  let prefetching = false;
  let refreshStopped = false;
  let refreshing;
  function requestFresh() {
    if (closed || finished || refreshStopped) return Promise.resolve(null);
    // 超时只结束本次等待。预取、断流和轮换共享仍在执行的同一次解析。
    refreshing ??= fetchSignature().finally(() => { refreshing = null; });
    return refreshing;
  }
  async function fetchSignature() {
    try {
      return await refresh();
    } catch (err) {
      if (err.retryable === false) {
        refreshStopped = true;
        spareUrl = null;
      }
      return null;
    }
  };
  let lastPrefetchAt = 0;

  const prefetch = () => {
    if (refreshStopped || !refresh || prefetching || Date.now() - lastPrefetchAt < 45000) return;
    prefetching = true;
    lastPrefetchAt = Date.now();
    Promise.resolve()
      .then(requestFresh)
      .then((u) => {
        if (u && !closed && !finished) { spareUrl = u; spareAt = Date.now(); log('spare_ready', {}); }
      })
      .catch(() => {})
      .finally(() => { prefetching = false; });
  };

  const takeSpare = () => {
    if (spareUrl && Date.now() - spareAt < 180000) {
      const u = spareUrl;
      spareUrl = null;
      currentUrl = u;
      log('spare_used', {});
      return u;
    }
    return null;
  };

  // 解析走平台接口，可能慢/挂住，这里也限时，别让它把整个换线流程拖死。
  const refreshUrl = async () => {
    if (!refresh) return null;
    try {
      const next = await sleep(3000, requestFresh());
      if (next) {
        if (spareUrl === next) spareUrl = null;
        currentUrl = next;
      }
      return next;
    } catch {
      return null;
    }
  };

  // 末包可能是音频。先确认同一视频帧，再定位已经转发的最后一个包。
  function overlapEnd(tags) {
    if (!lastVideo) return -1;
    const video = tags.findIndex(tag => tag.type === 9 && tag.ts === lastVideo.ts &&
      tag.buf.equals(lastVideo.buf));
    if (video < 0 || lastVideo === lastMedia) return video;
    return tags.findIndex((tag, i) => i > video && tag.ts === lastMedia.ts &&
      tag.buf.equals(lastMedia.buf));
  }

  // 确认重叠、接管和补发必须同步完成，避免其间旧连接继续写入。
  const switchWhenCaughtUp = async (conn, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (!closed && conn.alive) {
      if (conn.pending) {
        const end = overlapEnd(conn.pending);
        if (end >= 0 && !blocked && queuedBytes < FLV_MAX_QUEUE) {
          conn.seg = active.seg;
          active = conn;
          forward(conn, conn.pending.slice(end + 1));
          conn.pending = null;
          lastTagAt = Date.now();
          return true;
        }
      } else if (timeline.lastIn < 0 || conn.lastTs >= timeline.lastIn ||
                 (Date.now() > deadline && conn.lastTs > 0)) {
        active = conn;
        return true;
      }
      if (Date.now() > deadline) return false;
      await sleep(30);
    }
    return false;
  };

  // 第一段用已经建立好的连接
  active = startConn(upstream.body);
  if (!active) {
    finished = true;
    clearInterval(pumpTimer);
    clearInterval(gapWatch);
    return res.end();
  }

  let fails = 0;
  let silentFails = 0;    // 连续「静默掐掉且新连接也没出数据」的次数，防无限循环
  let cutLife = 0;        // 观察到的「服务端主动断流」寿命
  let learnedAt = 0;      // 学到的换线时机，0 = 还没学到
  let rotateCooldown = 0; // 换线失败后歇一会儿再试
  let rotating = false;

  try {
    while (!closed) {
      await sleep(100);
      if (closed) break;
      if (blocked || queuedBytes >= FLV_MAX_QUEUE) continue;

      // 停滞看门狗：上游「连接活着但不吐数据」（token 过期、CDN 挂死、链路半死）。
      // 观察期放宽一倍（CDN 冷启动慢），出过数据后 4s 没 tag 就判死——
      // 标记 silentKilled 让下面的重连分支处理，但别把这个寿命学进换线时机。
      if (active?.alive && !rotating) {
        const silent = Date.now() - lastTagAt;
        const limit = everTagged ? FLV_SILENT_KILL_MS : FLV_SILENT_KILL_MS * 2;
        if (silent > limit) {
          silentFails += 1;
          if (silentFails >= FLV_MAX_SILENT) {
            log('silent_giveup', { attempts: silentFails });
            console.error(`[flv] ${platform} 连续 ${silentFails} 条连接都无数据，结束转发`);
            break;
          }
          log('silent_kill', { connId: active.id, silentMs: silent, everTagged, silentFails });
          console.error(`[flv] ${platform} 上游静默 ${(silent / 1000).toFixed(1)}s，掐掉重连`);
          active.silentKilled = true;
          active.kill();
        }
      }

      if (!active.alive) {
        if (refreshStopped) break;
        const life = active.endedAt - active.startedAt;

        // 秒断的连接（签名失效 / CDN 并发限制 / 房间刚下播）连续出现就别无限重连
        if (life < 3000) {
          fails += 1;
          if (fails >= FLV_MAX_FAILURES) break;
          await sleep(300 * fails);
        } else {
          fails = 0;
          // 静默掐掉的连接寿命是随机的，不参与「服务端定时断流」的学习
          if (!active.silentKilled && life < 30 * 60000) {
            cutLife = cutLife ? Math.min(cutLife, life) : life;
            learnedAt = Math.max(FLV_ROTATE_MIN_AGE_MS, cutLife - FLV_ROTATE_LOOKAHEAD_MS);
          }
        }

        // 每条断开的连接只统计一次，不能用旧连接的寿命反复清零或增加失败次数。
        let conn;
        while (!closed) {
          const target = takeSpare() || (await refreshUrl()) || currentUrl;
          if (refreshStopped) break;
          conn = await openFresh(target);
          if (conn || closed) break;
          fails += 1;
          log('reconnect_fail', { prevLife: life, fails });
          if (fails >= FLV_MAX_FAILURES) break;
          await sleep(Math.min(300 * fails, 1200));
        }
        if (!conn || closed) break;
        active = conn;
        lastTagAt = Date.now();   // 给新连接一个完整的静默观察窗口
        prefetch();
        log('reconnect_ok', { prevLife: life, refreshed: !!refresh, fails });
        console.error(
          `[flv] ${platform} 重连成功（上一段 ${(life / 1000).toFixed(0)}s` +
          `${refresh ? '，已重新签名' : ''}）`,
        );
        continue;
      }

      // 提前换线：在 CDN 掐断之前把下一条建好、等它追上直播边缘，再切过去。
      // 切的时候老连接还在出数据，所以客户端看不到任何空档。
      const rotateAt = learnedAt || FLV_ROTATE_BY_PLATFORM[platform] || 0;
      const age = Date.now() - active.startedAt;
      // 换线前 25 秒就把新签名备好；没有换线策略的平台也每分钟备一次，防意外断流
      if (!spareUrl && !prefetching && age > 30000 && (rotateAt <= 0 || age > rotateAt - 25000)) prefetch();
      if (refreshStopped || rotateAt <= 0 || rotating || Date.now() < rotateCooldown) continue;
      if (age < rotateAt) continue;

      rotating = true;
      const t0 = Date.now();
      try {
        const fresh = takeSpare() || (await refreshUrl());
        if (refreshStopped) continue;
        const conn = await openFresh(fresh || currentUrl, true);
        if (!conn) {
          rotateCooldown = Date.now() + 5000;
          log('rotate_fail', { stage: 'open', age, hadSpare: !!fresh });
          console.error(`[flv] ${platform} 换线失败：新连接建不起来，继续用旧的`);
          continue;
        }
        const old = active;
        const ok = await switchWhenCaughtUp(conn, 1500);
        if (!ok) {
          conn.kill();
          rotateCooldown = Date.now() + 5000;
          log('rotate_fail', {
            stage: conn.pending && conn.tags ? 'no-overlap' : 'no-data',
            age,
            connId: conn.id,
            bytes: conn.bytes,
            tags: conn.tags,
            oldAlive: !!active.alive,
            waitMs: Date.now() - t0,
          });
          console.error(`[flv] ${platform} 换线失败：新连接未对齐，继续用旧的`);
          continue;
        }
        old.kill();
        prefetch();   // 立刻补一张备用签名，供这条连接中途意外断掉时用
        log('rotate_ok', {
          age,
          oldId: old.id,
          newId: conn.id,
          waitMs: Date.now() - t0,
          newBytes: conn.bytes,
        });
        console.error(
          `[flv] ${platform} 换线完成：conn#${old.id} 用了 ${(age / 1000).toFixed(0)}s，` +
          `conn#${conn.id} 已追上直播边缘`,
        );
      } finally {
        rotating = false;
      }
    }
  } finally {
    finished = true;
    clearInterval(gapWatch);
    if (gapStart) log('gap_end', { ms: Date.now() - gapStart, atEnd: true });
    clearInterval(pumpTimer);
    log('stream_end', { closed, droppedTags: timeline.dropped, lastOut: timeline.lastOut });
    for (const conn of conns) conn.kill();
    wake();
    while (!closed && queue.length) {
      pump(true);
      if (!closed && blocked) await new Promise(resolve => { resume = resolve; });
    }
    res.off('drain', onDrain);
    if (!closed) res.end();
  }
}

/** 把 m3u8 中的分片、密钥、初始化段全部指向本代理 */
function rewritePlaylist(text, baseUrl, platform, session) {
  const rewrite = (uri) => {
    try {
      const target = new URL(uri, baseUrl);
      if (session) rememberDouyinHls(session, target);
      return proxyURL(platform, target.href);
    } catch {
      return uri;
    }
  };

  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA / #EXT-X-I-FRAME-STREAM-INF
        return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewrite(uri)}"`);
      }
      return rewrite(trimmed);
    })
    .join('\n');
}

/** 轻量探测流地址是否还活着（下播后 CDN 会 403/404） */
export async function probeStream(platform, url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: REFERER[platform] || '' },
    });
    return res.ok;
  } catch {
    return false;
  }
}
