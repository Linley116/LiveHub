// 影子窗口 preload：观察弹幕分片及同房间的播放档位，通过 IPC 发给主进程。
//
// 注意：抖音的弹幕长轮询走的是 XMLHttpRequest（responseType=arraybuffer），
// 不是在 fetch 上，所以两套都要钩。
const { ipcRenderer, webFrame } = require('electron');
require('./background-video.cjs');
const douyinMedia = require('../server/lib/douyin-media.cjs');

const roomArg = process.argv.find((arg) => arg.startsWith('--livehub-room='));
const roomId = roomArg ? roomArg.slice('--livehub-room='.length) : '';

function pageBlocked() {
  return /安全验证|请完成验证|访问频繁|访问受限|captcha/i.test(document.title) ||
    !!document.querySelector('iframe[src*="captcha"]');
}

window.addEventListener('DOMContentLoaded', () => {
  if (roomId && pageBlocked()) ipcRenderer.send('livehub:shadow-playback', { roomId, blocked: true });
}, { once: true });

/** @param {typeof douyinMedia} parseMedia */
function install(parseMedia) {
  if (window.__livehubDanmakuHooked) return;
  window.__livehubDanmakuHooked = true;
  const MATCH = '/webcast/im/fetch/';

  // 仅观察官方页面自身的同房间响应，不发起新请求，也不传递请求头或完整响应。
  const isEnter = (url) => {
    if (!String(url).includes('/webcast/room/web/enter/')) return false;
    try {
      const u = new URL(url, location.href);
      return u.origin === 'https://live.douyin.com' && u.pathname === '/webcast/room/web/enter/' &&
        u.searchParams.get('web_rid') === location.pathname.slice(1);
    } catch { return false; }
  };
  // XHR 和 fetch 共享请求序号。旧响应只能报告访问限制，不能改写新房间状态。
  let latest = 0;
  const capture = (url, status, body, sequence) => {
    if (!isEnter(url)) return;
    const send = (data) => window.postMessage({
      __livehub: 'room-playback', roomId: location.pathname.slice(1), ...data,
    }, location.origin);
    if ([401, 403, 412, 429].includes(status)) return send({ blocked: true });
    if (status !== 200) return;
    let result;
    try {
      if (body instanceof ArrayBuffer) body = new TextDecoder().decode(body);
      result = typeof body === 'string' ? JSON.parse(body) : body;
    } catch {
      if (/验证|访问受限|频繁|captcha/i.test(body)) send({ blocked: true });
      return;
    }
    const data = result?.data;
    const messages = [result, data].flatMap(x => [x?.status_msg, x?.message, x?.msg, x?.prompts, x?.error]);
    if ([401, 403, 412, 429].includes(Number(result?.status_code ?? result?.code)) ||
        messages.some(s => typeof s === 'string' && /验证|登录|风控|受限|频繁|限流|captcha|verify|denied|forbidden|rate.?limit/i.test(s))) {
      return send({ blocked: true });
    }
    if (sequence !== latest) return;
    const room = Array.isArray(data?.data) && data.data[0];
    if (!room || ![0, '0'].includes(result?.status_code ?? result?.code ?? 0)) return;
    if (room.web_rid != null && (!['number', 'string'].includes(typeof room.web_rid) ||
        String(room.web_rid) !== location.pathname.slice(1))) return;
    // 下播页也会预加载推荐流。仅接受本次 enter 的主记录，不取 similar_rooms。
    if ([4, '4'].includes(room.status) && !room.stream_url) return send({ offline: true });
    if (![2, '2'].includes(room.status) || !room.stream_url) return;
    const media = parseMedia(room.stream_url);
    // 只传公开展示字段，禁止透传用户对象、响应正文和请求信息。
    const owner = room.owner || {};
    const user = data.user || {};
    const image = value => typeof value === 'string' ? value : value?.url_list?.[0] || value?.url;
    send({
      ...media,
      anchor: owner.nickname || user.nickname,
      title: room.title,
      avatar: image(owner.avatar_thumb) || image(user.avatar_thumb),
      cover: image(room.cover),
      coverAlt: room.cover?.url_list?.[1],
    });
  };

  const emit = (bytes) => {
    if (!bytes || !bytes.length) return;
    let binary = '';
    const STEP = 0x8000;
    for (let i = 0; i < bytes.length; i += STEP) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
    }
    window.postMessage({ __livehub: 'chunk', b64: btoa(binary) }, '*');
  };

  // 官方页面由初始 HTTP 响应切换到实时推送。旁听现有连接，不建立连接或发送消息。
  if (window.WebSocket) {
    window.WebSocket = new Proxy(window.WebSocket, {
      construct(Target, args, newTarget) {
        const socket = Reflect.construct(Target, args, newTarget);
        const url = new URL(socket.url);
        if (url.protocol === 'wss:' && /(^|\.)douyin\.com$/.test(url.hostname) &&
            url.pathname.startsWith('/webcast/im/push/')) {
          const roomId = location.pathname.slice(1);
          socket.addEventListener('message', async ({ data }) => {
            if (data instanceof Blob && data.size <= 512 * 1024) {
              data = await data.arrayBuffer().catch(() => null);
            }
            if (!(data instanceof ArrayBuffer) || data.byteLength > 512 * 1024) return;
            window.postMessage({ __livehub: 'im-push', roomId, data }, location.origin);
          });
        }
        return socket;
      },
    });
  }

  // XHR：arraybuffer 类型的 progress 事件里 response 是「累计」数据，按 offset 取增量
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__livehubUrl = String(url);
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const url = this.__livehubUrl || '';
    if (isEnter(url)) {
      const sequence = ++latest;
      this.addEventListener('load', () => capture(this.responseURL, this.status, this.response, sequence), { once: true });
    }
    if (url.includes(MATCH)) {
      let sent = 0;
      const flush = () => {
        try {
          const buf = this.response;
          if (buf instanceof ArrayBuffer) {
            if (buf.byteLength > sent) {
              emit(new Uint8Array(buf.slice(sent)));
              sent = buf.byteLength;
            }
          } else if (typeof buf === 'string' && buf.length > sent) {
            emit(new TextEncoder().encode(buf.slice(sent)));
            sent = buf.length;
          }
        } catch (err) {
          /* 读不到就跳过这一帧 */
        }
      };
      this.addEventListener('progress', flush);
      this.addEventListener('readystatechange', () => {
        if (this.readyState >= 3) flush();
        if (this.readyState === 4 && this.response instanceof Blob) {
          this.response.arrayBuffer().then((b) => emit(new Uint8Array(b))).catch(() => {});
        }
      });
    }
    return origSend.apply(this, args);
  };

  // fetch：保留一份，兼容页面切回 fetch 的情况
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      const input = args[0];
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const promise = origFetch.apply(this, args);
      if (isEnter(url)) {
        const sequence = ++latest;
        promise.then(async res => {
          if (isEnter(res.url)) capture(res.url, res.status, await res.clone().text(), sequence);
        }).catch(() => {});
      }
      if (!url.includes(MATCH)) return promise;
      return promise.then((res) => {
        try {
          const clone = res.clone();
          if (clone.body) {
            const reader = clone.body.getReader();
            (async () => {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                emit(value);
              }
            })().catch(() => {});
          }
        } catch (err) {
          /* ignore */
        }
        return res;
      });
    };
  }
}

webFrame.executeJavaScript(`(${install.toString()})(${douyinMedia.toString()})`).catch(() => {});

window.addEventListener('message', (event) => {
  const data = event.data;
  if (event.source !== window || event.origin !== 'https://live.douyin.com') return;
  if (data?.__livehub === 'im-push') {
    if (data.roomId === roomId && data.data instanceof ArrayBuffer &&
        data.data.byteLength <= 512 * 1024 && !pageBlocked()) {
      ipcRenderer.send('livehub:danmaku-push', { roomId, data: data.data });
    }
    return;
  }
  if (data?.__livehub === 'room-playback') {
    if (data.roomId !== roomId) return;
    const { blocked, flv_pull_url, hls_pull_url_map } = data;
    if (blocked || pageBlocked()) {
      ipcRenderer.send('livehub:shadow-playback', { roomId, blocked: true });
    } else {
      if (data.offline === true) {
        ipcRenderer.send('livehub:shadow-playback', { roomId, offline: true });
        return;
      }
      const payload = { roomId, flv_pull_url, hls_pull_url_map };
      if (data.hls_pull_url) payload.hls_pull_url = data.hls_pull_url;
      for (const key of ['anchor', 'title', 'avatar', 'cover', 'coverAlt']) {
        if (typeof data[key] === 'string' && data[key].length <= 8192) payload[key] = data[key];
      }
      ipcRenderer.send('livehub:shadow-playback', payload);
    }
    return;
  }
  if (!data || data.__livehub !== 'chunk' || !data.b64) return;
  ipcRenderer.send('livehub:danmaku-chunk', { roomId, b64: data.b64 });
});
