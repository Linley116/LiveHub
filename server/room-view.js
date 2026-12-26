// HTTP 响应在这里生成代理地址，存储和解析缓存始终保留原始地址。
import { PLATFORMS } from './resolvers/index.js';
import { roomKey } from './store.js';
import { proxyURL } from './proxy.js';

export function withProxy(data, platform) {
  return {
    ...decorateRoom({ ...data, platform }),
    key: roomKey(platform, data.roomId),
    author: PLATFORMS[platform]?.name || platform,
    // r/n 让代理在断流时能自己重新解析一条新签名（CDN 的地址是一次性的）
    streams: (data.streams || []).map((s) => ({
      ...s,
      url: proxyURL(platform, s.url, { room: data.roomId, name: s.name, q: s.rate ?? s.qn ?? s.bitRate ?? '' }),
    })),
  };
}

export function decorateRoom(room) {
  return {
    ...room,
    cover: room.cover ? proxyURL(room.platform, room.cover, { image: true, hasBackup: !!room.coverAlt }) : '',
    coverAlt: room.coverAlt ? proxyURL(room.platform, room.coverAlt, { image: true }) : '',
    avatar: room.avatar ? proxyURL(room.platform, room.avatar, { image: true }) : '',
  };
}
