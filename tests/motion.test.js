import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../web/motion.js', import.meta.url), 'utf8');

function scene() {
  const listeners = {};
  const addEventListener = (name, fn) => { listeners[name] = fn; };
  const media = { matches: false, addEventListener };
  const document = { addEventListener, getElementById() {} };
  const window = { addEventListener };
  const animations = [];
  class Element {
    left = 0;
    style = {};
    getBoundingClientRect() {
      return { left: this.left, width: 80, top: 10, bottom: 90 };
    }
    animate([from]) {
      const animation = { from, cancel() { this.cancelled = true; } };
      animations.push(animation);
      return animation;
    }
  }
  runInNewContext(source, {
    window, document, innerHeight: 600, Element, matchMedia: () => media,
    getComputedStyle: () => ({ getPropertyValue: () => '140ms' }),
  });
  return { motion: window.hubMotion, document, media, listeners, animations, node: new Element() };
}

test('反向操作从当前画面接续，旧动画回调不能移除新动画', () => {
  const { motion, node, animations, listeners } = scene();
  const finish = motion.capture([node]);
  node.left = 200;
  finish();
  assert.equal(animations[0].from.translate, '-200px 0px');
  node.left = 75;
  const reverse = motion.capture([node]);
  node.left = 0;
  reverse();
  assert.ok(animations[0].cancelled);
  assert.equal(animations[1].from.translate, '75px 0px');
  animations[0].oncancel();
  listeners.resize();
  assert.ok(animations[1].cancelled);
});

test('重复反馈合并，切后台与开启减少动态效果均立即停止', () => {
  const { motion, node, animations, media, document, listeners } = scene();
  motion.feedback(node);
  motion.feedback(node);
  document.hidden = true;
  listeners.visibilitychange();
  assert.ok(animations[0].cancelled);
  assert.equal(motion.capture([node]), undefined);
  document.hidden = false;
  motion.feedback(node);
  media.matches = true;
  listeners.change();
  assert.ok(animations[1].cancelled);
  motion.feedback(node);
  assert.equal(animations.length, 2);
});

test('侧栏切换时从播放器原有的中心和大小开始过渡', () => {
  const { motion, node, animations } = scene();
  node.id = 'watchPlayer';
  node.getBoundingClientRect = () => ({ left: 300, top: 100, width: 800, height: 450, bottom: 550 });
  const finish = motion.capture([node]);
  node.getBoundingClientRect = () => ({ left: 100, top: 50, width: 960, height: 540, bottom: 590 });
  finish();
  assert.equal(animations[0].from.translate, '120px 5px');
  assert.equal(animations[0].from.scale, [800 / 960, 450 / 540].join(' '));
});

test('播放器合成提示仅保留到动画结束，反向、隐藏和取消都可回收', () => {
  const { motion, node, animations, listeners } = scene();
  node.id = 'watchPlayer';
  node.getBoundingClientRect = () => ({ left: node.left, top: 20, width: 800, height: 450, bottom: 470 });
  const move = left => {
    const finish = motion.capture([node]);
    node.left = left;
    finish();
  };
  move(100);
  assert.equal(node.style.willChange, 'transform');
  move(0);
  animations[0].oncancel();
  assert.equal(node.style.willChange, 'transform');
  animations[1].onfinish();
  assert.equal(node.style.willChange, '');
  move(100);
  listeners.visibilitychange();
  assert.ok(animations[2].cancelled);
  assert.equal(node.style.willChange, '');
  move(0);
  animations[3].oncancel();
  assert.equal(node.style.willChange, '');
});

test('播放器宽高比变化也等比过渡，位置与尺寸未变时不创建动画', () => {
  const { motion, node, animations } = scene();
  node.id = 'watchPlayer';
  node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360, bottom: 360 });
  motion.capture([node])();
  assert.equal(animations.length, 0);
  const finish = motion.capture([node]);
  node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 500, bottom: 500 });
  finish();
  assert.equal(animations[0].from.scale, '0.72 0.72');
});
