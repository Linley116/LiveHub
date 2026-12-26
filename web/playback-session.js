// @ts-check
/**
 * 一次进房可能包含多次解析。每次解析拥有独立的取消信号，重试沿用进房时间。
 * @typedef {{roomKey:string, platform:string, origin:string, startAt:number,
 *   firstResolveStartAt:number|null, resolveStartAt:number|null, resolveEndAt:number|null,
 *   protocol:string, attemptId:number, retried:boolean, retries:number, recorded:boolean,
 *   frameId:number|null, frameVideo:HTMLVideoElement|null, cleanup:(()=>void)|null}} FrameSession
 */

/** @param {(key:string) => boolean} isWatching */
function createPlaybackSession(isWatching) {
  /** @type {FrameSession|null} */
  let firstFrame = null;
  /** @type {AbortController|null} */
  let active = null;
  let requestId = 0;

  function cancelRequest() {
    requestId++;
    active?.abort();
    active = null;
  }

  function leave() {
    clearFirstFrameSession();
    cancelRequest();
  }

  function offline() {
    if (firstFrame) firstFrame.retried = true;
    if (!active) return false;
    cancelRequest();
    return true;
  }

  /** @param {string} key @param {{isReconnect?:boolean, fromEntry?:boolean}} options */
  function begin(key, options) {
    cancelRequest();
    const controller = active = new AbortController();
    if (!options.isReconnect && !options.fromEntry) clearFirstFrameSession();
    const frame = firstFrame?.roomKey === key ? firstFrame : null;
    if (frame) {
      frame.attemptId++;
      if (options.isReconnect) {
        frame.retried = true;
        frame.retries++;
        frame.resolveStartAt = null;
        frame.resolveEndAt = null;
        frame.protocol = '';
      }
    }
    const current = () => active === controller && firstFrame === frame;
    return {
      controller, requestId,
      resolving() {
        if (!frame || !current()) return;
        frame.resolveStartAt = monotonicNow();
        frame.firstResolveStartAt ??= frame.resolveStartAt;
      },
      /** @param {number} at */
      resolved(at) {
        if (frame && current()) frame.resolveEndAt = at;
      },
      retrying() {
        if (frame && current()) frame.retried = true;
      },
      finish() {
        if (active === controller) active = null;
      },
    };
  }

  const PENDING_SELECT_MAX_MS = 2000;

  /** @type {{key:string, origin:string, at:number}|null} */
  let pendingRoomSelect = null;

  function monotonicNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  /** @param {number} value */
  const roundMs = (value) => Math.round(Math.max(0, Number(value) || 0) * 10) / 10;

  function clearPendingRoomSelect() {
    pendingRoomSelect = null;
  }

  /** @param {string} key @param {string} origin */
  function markRoomSelect(key, origin) {
    if (!key) {
      pendingRoomSelect = null;
      return;
    }
    pendingRoomSelect = { key, origin, at: monotonicNow() };
  }

  /** @param {string} key */
  function consumeRoomSelect(key) {
    const pending = pendingRoomSelect;
    pendingRoomSelect = null;
    const now = monotonicNow();
    if (!pending || pending.key !== key) return { origin: 'route', startAt: now };
    if (!Number.isFinite(pending.at) || now < pending.at || now - pending.at > PENDING_SELECT_MAX_MS) {
      return { origin: 'route', startAt: now };
    }
    return { origin: pending.origin, startAt: pending.at };
  }

  /** @param {{ key:string, platform:string }} room
   * @param {{ origin?:string, startAt?:number }} [meta] */
  function enter(room, { origin = 'route', startAt = monotonicNow() } = {}) {
    clearFirstFrameSession();
    firstFrame = {
      roomKey: room.key,
      platform: room.platform || 'unknown',
      origin: origin === 'card' || origin === 'sidebar' ? origin : 'route',
      startAt,
      firstResolveStartAt: null,
      resolveStartAt: null,
      resolveEndAt: null,
      protocol: '',
      attemptId: 0,
      retried: false,
      retries: 0,
      recorded: false,
      frameId: null,
      frameVideo: null,
      cleanup: null,
    };
  }

  function cancelFirstFrameProbe(session = firstFrame) {
    if (!session) return;
    if (session.frameId != null && typeof session.frameVideo?.cancelVideoFrameCallback === 'function') {
      try { session.frameVideo.cancelVideoFrameCallback(session.frameId); } catch {}
    }
    session.frameId = null;
    session.frameVideo = null;
    if (session.cleanup) {
      const cleanup = session.cleanup;
      session.cleanup = null;
      cleanup();
    }
  }

  function clearFirstFrameSession() {
    cancelFirstFrameProbe(firstFrame);
    firstFrame = null;
  }

  /** @param {FrameSession} session @param {'rvfc'|'fallback'} method @param {number} firstFrameAt */
  function reportFirstFrame(session, method, firstFrameAt) {
    if (!session || session.recorded || typeof fetch !== 'function') return;
    const { resolveEndAt, resolveStartAt } = session;
    session.recorded = true;
    cancelFirstFrameProbe(session);
    if (firstFrame === session) firstFrame = null;
    if (!Number.isFinite(session.startAt) || resolveEndAt == null || !Number.isFinite(resolveEndAt)) return;
    const firstResolveStart = session.firstResolveStartAt ?? resolveStartAt ?? resolveEndAt;
    const resolveStart = resolveStartAt ?? resolveEndAt;
    const payload = {
      kind: 'first_frame',
      platform: session.platform || 'unknown',
      protocol: session.protocol === 'flv' || session.protocol === 'hls' ? session.protocol : 'unknown',
      origin: session.origin === 'card' || session.origin === 'sidebar' ? session.origin : 'route',
      method: method === 'rvfc' ? 'rvfc' : 'fallback',
      retried: Boolean(session.retried),
      retries: session.retries || 0,
      prepMs: roundMs(firstResolveStart - session.startAt),
      resolveMs: roundMs(resolveEndAt - resolveStart),
      waitMs: roundMs(firstFrameAt - resolveEndAt),
      totalMs: roundMs(firstFrameAt - session.startAt),
    };
    Promise.resolve(fetch('/api/diagnostics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })).catch(() => {});
  }

  /** @param {{type:string}} stream @param {HTMLVideoElement} video @param {AbortSignal} signal */
  function armFirstFrameProbe(stream, video, signal) {
    const session = firstFrame;
    if (!session || session.recorded || !video) return;
    if (!isWatching(session.roomKey)) return;
    if (stream.type !== 'flv' && stream.type !== 'hls') return;
    cancelFirstFrameProbe(session);
    session.protocol = stream.type;
    const attemptId = session.attemptId;
    const isCurrent = () =>
      !signal.aborted &&
      !session.recorded &&
      firstFrame === session &&
      session.attemptId === attemptId &&
      isWatching(session.roomKey);

    if (typeof video.requestVideoFrameCallback === 'function') {
      session.frameVideo = video;
      const frameId = video.requestVideoFrameCallback((now, metadata) => {
        if (!isCurrent()) return;
        // 优先取帧提交给合成器的时间，避免之前的主线程任务推迟回调执行而抬高耗时。
        const observedAt = monotonicNow();
        /** @param {number} time */
        const valid = time => Number.isFinite(time) && session.resolveEndAt != null &&
          time >= session.resolveEndAt && time <= observedAt;
        const presentedAt = metadata?.presentationTime;
        const firstFrameAt = valid(presentedAt) ? presentedAt : valid(now) ? now : observedAt;
        reportFirstFrame(session, 'rvfc', firstFrameAt);
      });
      if (isCurrent()) session.frameId = frameId;
      else if (frameId != null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(frameId); } catch {}
      }
      return;
    }

    // 降级采样：无 requestVideoFrameCallback 时，需同时满足 playing 且 readyState >= 2。
    let hasPlaying = false;
    const onFrameData = () => {
      if (isCurrent() && hasPlaying && video.readyState >= 2) {
        reportFirstFrame(session, 'fallback', monotonicNow());
      }
    };
    const onPlaying = () => {
      hasPlaying = true;
      onFrameData();
    };
    session.cleanup = () => {
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('loadeddata', onFrameData);
    };
    video.addEventListener('playing', onPlaying, { signal });
    video.addEventListener('loadeddata', onFrameData, { signal });
  }

  return {
    enter, begin, leave, offline,
    get requestId() { return requestId; },
    get firstFrame() { return firstFrame; },
    clearPendingRoomSelect, markRoomSelect, consumeRoomSelect, monotonicNow,
    cancelFirstFrameProbe, clearFirstFrameSession, armFirstFrameProbe,
  };
}
