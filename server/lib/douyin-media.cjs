// @ts-check
// 同时用于 Node 和桌面页面。安装到页面的函数必须自包含，只返回媒体地址。
/** @param {unknown} input */
function douyinMedia(input) {
  /** @param {unknown} x @returns {x is Record<string, unknown>} */
  function object(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
  /** @param {unknown} x */
  function address(x) {
    if (typeof x !== 'string' || x.length > 8192 || !/^https?:\/\//i.test(x)) return '';
    try {
      const u = new URL(x);
      return u.username || u.password ? '' : x;
    } catch { return ''; }
  }
  /** @param {unknown} x */
  function decode(x) {
    if (typeof x !== 'string') return x;
    try { return JSON.parse(x); } catch { return null; }
  }
  /** @param {string} key */
  function valid(key) {
    return /^[a-z0-9][a-z0-9_-]{0,39}$/i.test(key) && !Object.hasOwn(Object.prototype, key);
  }
  /** @param {unknown} source @returns {Record<string, string>} */
  function map(source) {
    if (!object(source)) return {};
    return Object.fromEntries(Object.entries(source).filter(([k]) => valid(k))
      .map(([k,v]) => [k, address(v)]).filter(([,v]) => v));
  }

  const source = object(input) ? input : {};
  const flv = map(source.flv_pull_url);
  const hls = map(source.hls_pull_url_map);
  const single = address(source.hls_pull_url);
  const hasMedia = () => single || Object.keys(flv).length || Object.keys(hls).length;
  const core = decode(source.live_core_sdk_data);
  for (const container of [source, core]) {
    if (hasMedia()) break;
    if (!object(container)) continue;
    const pull = decode(container.pull_data);
    if (!object(pull)) continue;
    const parsed = decode(pull.stream_data);
    if (!object(parsed)) continue;
    const data = parsed.data;
    if (!object(data) && !Array.isArray(data)) continue;
    for (const [key, item] of Object.entries(data)) {
      if (!object(item) || !object(item.main)) continue;
      const tier = Array.isArray(data) ? String(item.sdk_key ?? item.quality ?? 'SDK_' + key) : key;
      if (!valid(tier)) continue;
      const f = address(item.main.flv);
      const h = address(item.main.hls);
      if (f) flv[tier] = f;
      if (h) hls[tier] = h;
    }
  }
  return { flv_pull_url: flv, hls_pull_url_map: hls, hls_pull_url: single };
}

module.exports = douyinMedia;
