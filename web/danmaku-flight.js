// 所有轨道使用相同的像素速度。只在进场或几何变化时计算，不逐帧读取布局。
function danmakuGeometry(width, height, style) {
  const pitch = Math.ceil(style.fontSize * 1.45) + 4;
  const fraction = { top: .32, half: .52, full: .86 }[style.area] || .52;
  const lanes = Math.max(1, Math.floor(height * fraction / pitch));
  const speed = Math.max(82, Math.min(165, width / 9)) * 10 / (15 - style.speed * .5);
  return { width, height, pitch, lanes, speed, gap: Math.max(18, style.fontSize * 1.5) };
}

function createDanmakuFlights() {
  const flights = new Map();
  let observer, geometry, cursor = 0;
  let availableAt = 0;

  function remove(node) {
    const flight = flights.get(node);
    if (flight) {
      flight.animation.onfinish = null;
      flight.animation.cancel();
      flights.delete(node);
      availableAt = 0;
    }
    node.remove();
    if (!flights.size) {
      observer?.disconnect();
      geometry = null;
      cursor = 0;
    }
  }

  function reset() {
    for (const node of flights.keys()) remove(node);
  }

  // cqw 跟随弹幕层同步布局，避免 ResizeObserver 回调前一帧仍沿用旧宽度。
  const keyframes = [{ transform: 'translateX(0)' }, { transform: 'translateX(calc(-100cqw - 100%))' }];

  function resize(layer, style) {
    const width = layer.clientWidth, height = layer.clientHeight;
    // macOS 切换全屏会短暂报告不可见或零尺寸，不使用中间值重建弹幕。
    if (!width || !height) return;
    geometry = danmakuGeometry(width, height, style);
    availableAt = 0;
    const items = Array.from(flights, ([node, f]) => ({
      node, f, length: node.offsetWidth, progress: f.animation.effect.getComputedTiming().progress,
    }));
    for (const { node, f, length, progress } of items) {
      if (progress == null || progress >= 1) continue;
      f.length = length;
      const duration = 1000 * (width + length) / geometry.speed;
      f.animation.effect.updateTiming({ duration });
      f.animation.currentTime = progress * duration;
      // 已在途的弹幕保留原轨道。缩小时不把不同轨道强制挤进同一行。
      node.style.top = Math.min(f.lane * geometry.pitch, Math.max(0, height - geometry.pitch)) + 'px';
    }
  }

  function laneFor(now) {
    const { speed, gap, lanes } = geometry;
    const blocked = new Set();
    let earliest = Infinity;
    for (const f of flights.values()) {
      const remaining = (f.length + gap) * 1000 / speed - (f.animation.currentTime || 0);
      if (remaining > 0) {
        blocked.add(f.lane);
        earliest = Math.min(earliest, remaining);
      }
    }
    for (let i = 0; i < lanes; i++) {
      const lane = (cursor + i) % lanes;
      if (!blocked.has(lane)) {
        cursor = (lane + 1) % lanes;
        return lane;
      }
    }
    // 满轨时只丢弃新消息，不排队。下次尝试仍以实际动画进度为准。
    availableAt = now + earliest;
    return -1;
  }

  function add(layer, node, getStyle) {
    const now = performance.now();
    if (now < availableAt) return false;
    if (!geometry) {
      resize(layer, getStyle());
      if (!geometry) return false;
      observer ??= new ResizeObserver(() => {
        if (flights.size) resize(layer, getStyle());
      });
      observer.observe(layer);
    }
    const lane = laneFor(now);
    if (lane < 0) return false;
    node.style.top = lane * geometry.pitch + 'px';
    layer.appendChild(node);
    const length = node.offsetWidth;
    const duration = 1000 * (geometry.width + length) / geometry.speed;
    const animation = node.animate(keyframes, { duration, easing: 'linear', fill: 'both' });
    flights.set(node, { lane, length, animation });
    animation.onfinish = () => remove(node);
    return true;
  }

  return { add, remove, reset, refresh(layer, style) { if (flights.size) resize(layer, style); },
    busy() { return availableAt > 0 && performance.now() < availableAt; } };
}
