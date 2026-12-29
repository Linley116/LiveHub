// 离散状态交给 CSS。需要从当前画面移动到新布局时，前后各读一批位置，
// 只合成可见内容，不在每一帧读尺寸或改网格列宽。
window.hubMotion = (() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const root = getComputedStyle(document.documentElement);
  const duration = name => parseFloat(root.getPropertyValue('--motion-' + name));
  const layout = duration('layout');
  const feedback = duration('feedback');
  const curve = root.getPropertyValue('--motion-curve').trim();
  const running = new Map();
  const enabled = () => !reduced.matches && !document.hidden && !!Element.prototype.animate;
  function stop() {
    for (const [node, animation] of running) {
      animation.cancel();
      if (node.id === 'watchPlayer') node.style.willChange = '';
    }
    running.clear();
  }
  reduced.addEventListener('change', () => {
    stop();
    document.getElementById('danmakuOverlay')?.replaceChildren();
  });
  document.addEventListener('visibilitychange', stop);
  window.addEventListener('resize', stop);

  function play(node, from, ms) {
    running.get(node)?.cancel();
    // 仅在播放器变换期间提示合成，避免常驻整块视频图层。
    if (node.id === 'watchPlayer') node.style.willChange = 'transform';
    const animation = node.animate([from, {}], { duration: ms, easing: curve });
    running.set(node, animation);
    const done = () => {
      if (running.get(node) !== animation) return;
      running.delete(node);
      if (node.id === 'watchPlayer') node.style.willChange = '';
    };
    animation.onfinish = animation.oncancel = done;
  }

  function feedbackFor(node) {
    if (!node || !enabled() || running.has(node)) return;
    play(node, { opacity: .52, translate: '0 2px' }, feedback);
  }

  function capture(nodes) {
    if (!enabled()) return;
    const visible = nodes.filter(Boolean);
    const before = visible.map(node => node.getBoundingClientRect());
    return () => {
      for (const node of visible) running.get(node)?.cancel();
      const after = visible.map(node => node.getBoundingClientRect());
      visible.forEach((node, i) => {
        const a = before[i], b = after[i];
        if (!a.width || !b.width || b.top >= innerHeight || b.bottom <= 0) return;
        // 播放器同时变化尺寸和位置。按中心对齐两个矩形，避免新宽度叠加旧偏移越界。
        if (node.id === 'watchPlayer' && a.height && b.height) {
          const x = a.left - b.left + (a.width - b.width) / 2;
          const y = a.top - b.top + (a.height - b.height) / 2;
          const scale = Math.min(a.width / b.width, a.height / b.height);
          if (Math.abs(x) + Math.abs(y) < 1 && Math.abs(scale - 1) < .001) return;
          play(node, { translate: x + 'px ' + y + 'px', scale: scale + ' ' + scale }, layout);
          return;
        }
        const dx = a.left - b.left, dy = a.top - b.top;
        if (Math.abs(dx) + Math.abs(dy) < 1) return;
        play(node, { translate: dx + 'px ' + dy + 'px' }, layout);
      });
    };
  }
  // 按房间身份衔接筛选和换列。只读首屏，跨行大跳不横穿其他卡片。
  function cards(grid) {
    if (!enabled() || !grid?.firstElementChild) return;
    function snapshot() {
      const entries = new Map();
      for (let i = 0; i < Math.min(24, grid.children.length); i++) {
        const node = grid.children[i];
        const rect = node.getBoundingClientRect();
        if (!rect.width || rect.top >= innerHeight) break;
        if (rect.bottom > 0) entries.set(node.firstElementChild.dataset.roomKey, { node, rect });
      }
      return entries;
    }
    const before = snapshot();
    if (!before.size) return;
    return () => {
      for (const { node } of before.values()) running.get(node)?.cancel();
      const after = snapshot();
      // 换列时旧位置不再构成相同的行，逐张平移会相互覆盖。
      const wraps = [...after].some(([key, { rect }]) => {
        const previous = before.get(key)?.rect;
        return previous && (Math.abs(previous.top - rect.top) > 60 || Math.abs(previous.width - rect.width) > 1);
      });
      for (const [key, { node, rect }] of after) {
        const old = before.get(key)?.rect;
        const dx = old && old.left - rect.left;
        const dy = old && old.top - rect.top;
        if (wraps || !old || Math.abs(dx) > rect.width) feedbackFor(node);
        else if (Math.abs(dx) + Math.abs(dy) >= 1) play(node, { translate: dx + 'px ' + dy + 'px' }, layout);
      }
    };
  }
  return { capture, cards, feedback: feedbackFor, get reduced() { return reduced.matches; } };
})();
