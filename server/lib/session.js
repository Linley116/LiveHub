import { AsyncLocalStorage } from 'node:async_hooks';

const active = new Map();
const context = new AsyncLocalStorage();
const listeners = new Set();

export function sessionSignal(platform) {
  if (!active.has(platform)) active.set(platform, new AbortController());
  return active.get(platform).signal;
}

export function onSessionChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function invalidateSession(platform) {
  const old = active.get(platform);
  active.delete(platform);
  old?.abort(Object.assign(Error('账号已切换，请重新进入'), { code: 'SESSION_CHANGED', retryable: false }));
  for (const fn of listeners) {
    try { fn(platform); } catch { console.warn('[session] 会话清理异常'); }
  }
}

// 同一次解析可能跨多次 await 发起请求。换号后，连后续的请求也必须停止。
export function currentSignal() {
  const signal = context.getStore();
  signal?.throwIfAborted();
  return signal;
}

export async function inSession(platform, task, dispose) {
  const signal = sessionSignal(platform);
  try {
    const result = await context.run(signal, task);
    if (signal.aborted) dispose?.(result);
    return result;
  } finally {
    signal.throwIfAborted();
  }
}
