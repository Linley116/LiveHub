// @ts-check
// 只允许适配器从当前房间记录明确读出的别名。抖音 web_rid 必须原样匹配。
/** @param {string} platform @param {string} requested @param {unknown} actual @param {unknown} [alias] */
export function assertRoom(platform, requested, actual, alias) {
  const id = String(requested);
  if (actual && (String(actual) === id || (platform !== 'douyin' && alias && String(alias) === id))) return;
  throw Object.assign(Error('平台返回了其他房间，已停止播放'), { code: 'ROOM_MISMATCH', retryable: false });
}
