import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../web/danmaku-flight.js', import.meta.url), 'utf8');
function fixture() {
  let time = 0, observer;
  const env = {
    performance: { now: () => time },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observer = this.callback; }
      disconnect() { observer = null; }
    },
  };
  runInNewContext(script, env);
  const renderer = env.createDanmakuFlights();
  const style = { fontSize: 14, speed: 10, area: 'half' };
  const layer = { clientWidth: 900, clientHeight: 50, appendChild() {} };
  function add(length) {
    const node = {
      offsetWidth: length, style: {}, remove() { this.removed = true; },
      animate(_, { duration }) {
        const animation = {
          currentTime: 0,
          cancel() { this.cancelled = true; },
          effect: {
            duration,
            getComputedTiming() { return { progress: animation.currentTime / this.duration }; },
            updateTiming(timing) { this.duration = timing.duration; },
          },
        };
        return this.animation = animation;
      },
    };
    return renderer.add(layer, node, () => style) && node;
  }
  return { layer, style, renderer, add, env, observer: () => observer, advance(ms) { time += ms; } };
}

test('单轨满载丢弃不积压，长短文字保持同速和安全间距', () => {
  const f = fixture();
  const a = f.add(100);
  assert.equal(a.animation.effect.duration, 10000);
  assert.equal(f.add(300), false);
  assert.equal(f.renderer.busy(), true);
  f.advance(1300);
  a.animation.currentTime = 1300;
  const b = f.add(300);
  assert.equal(b.animation.effect.duration, 12000);
  assert.equal(b.style.top, a.style.top);
  a.animation.onfinish();
  assert.ok(a.removed && a.animation.cancelled);
  f.renderer.reset();
  assert.ok(b.removed && b.animation.cancelled);
  assert.equal(f.observer(), null);
});

test('尺寸、字号和速度变化沿用同一动画及归一化进度，零尺寸不清空', () => {
  const f = fixture();
  const node = f.add(100);
  const a = node.animation;
  a.currentTime = 4200;
  for (const width of [0, 360, 1200, 1920, 900]) {
    f.layer.clientWidth = width;
    f.observer()();
    assert.equal(node.animation, a);
    assert.ok(Math.abs(a.effect.getComputedTiming().progress - .42) < 1e-6);
  }
  f.style.speed = 20;
  node.offsetWidth = 200;
  f.renderer.refresh(f.layer, f.style);
  assert.equal(a.effect.duration, 5500);
  assert.ok(Math.abs(a.currentTime - 2310) < 1e-6);
  assert.equal(node.removed, undefined);
});

test('竖屏速度有下限，宽屏速度有上限，字号和显示区域决定轨道数', () => {
  const { env, style } = fixture();
  const geometry = w => env.danmakuGeometry(w, 700, style);
  assert.equal(geometry(360).speed, 82);
  assert.equal(geometry(3800).speed, 165);
  const half = geometry(900).lanes;
  style.area = 'full';
  assert.ok(geometry(900).lanes > half);
  style.fontSize = 26;
  assert.ok(geometry(900).lanes < half + 1);
});
