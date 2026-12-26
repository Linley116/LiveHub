// @ts-check
import douyinMedia from '../lib/douyin-media.cjs';

/** @type {Record<string, string>} */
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

const order = new Map(['ORIGIN', 'ORIGION', 'FULL_HD1', 'HD1', 'SD1', 'SD2', 'LD1', 'LD2']
  .map((key, i) => [key, Math.max(0, i - 2)]));

/** @param {unknown} input */
export function extractStreams(input) {
  const { flv_pull_url, hls_pull_url_map, hls_pull_url } = douyinMedia(input);
  /** @type {import('./contract.js').Line[]} */
  const result = [];
  for (const type of /** @type {const} */ (['flv', 'hls'])) {
    const map = type === 'flv' ? flv_pull_url : hls_pull_url_map;
    for (const [quality, url] of Object.entries(map)) {
      const label = QUALITY_LABEL[quality.toUpperCase()] || quality;
      result.push({ name: label + ' · ' + type.toUpperCase(), type, url, quality });
    }
  }
  if (hls_pull_url && !result.some(line => line.url === hls_pull_url)) {
    result.push({ name: '原画 · HLS', type: 'hls', url: hls_pull_url });
  }
  // 已知档位优先，同档 FLV 在前。未知档位保留原名，保持上游顺序。
  /** @param {import('./contract.js').Line} line */
  const rank = line => order.get(line.quality?.toUpperCase() || '') ?? 9;
  return result.sort((a,b) => rank(a) - rank(b) || Number(a.type === 'hls') - Number(b.type === 'hls'));
}
