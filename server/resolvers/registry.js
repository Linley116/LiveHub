// @ts-check
// 四平台解析入口和会话隔离
import * as bilibili from './bilibili.js';
import * as huya from './huya.js';
import * as douyu from './douyu.js';
import * as douyin from './douyin.js';
import { resolvePlatform } from './contract.js';
import { inSession } from '../lib/session.js';
/** @typedef {import('./contract.js').Platform} Platform */
/** @type {Record<Platform, import('./contract.js').PlatformAdapter>} */
export const PLATFORMS = {
  bilibili: { ...bilibili.meta, id: 'bilibili', resolve: bilibili.resolve },
  huya: { ...huya.meta, id: 'huya', resolve: huya.resolve },
  douyu: { ...douyu.meta, id: 'douyu', resolve: douyu.resolve },
  douyin: { ...douyin.meta, id: 'douyin', resolve: douyin.resolve },
};

export const PLATFORM_IDS = Object.keys(PLATFORMS);

/** @param {Platform} platform @param {string|number} roomId
 * @param {import('./contract.js').ResolveOptions} [opts] */
export async function resolveRoom(platform, roomId, opts = {}) {
  const p = PLATFORMS[platform];
  if (!Object.hasOwn(PLATFORMS, platform)) throw new Error(`未知平台：${platform}`);
  return inSession(platform, () => resolvePlatform(p, String(roomId), opts)).catch(err => {
    if ([401, 403, 412, 429].includes(err.status)) {
      throw Object.assign(Error('平台访问受限，请稍后手动重试'), { code: 'ACCESS_DENIED', retryable: false });
    }
    throw err;
  });
}
