import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const desktop = fileURLToPath(new URL('../desktop/', import.meta.url));
const require = createRequire(import.meta.url);

// 在隔离的模拟文档运行窗口实际指定的 preload，不访问网络或加载 Electron。
function load(file, globals) {
  const mod = { exports: {} };
  runInNewContext(readFileSync(file, 'utf8'), {
    module: mod, __dirname: dirname(file), ...globals,
    require(name) {
      if (name === 'electron') return globals.electron;
      if (name.startsWith('./')) return load(resolve(dirname(file), name), globals);
      return require(name);
    },
  });
  return mod.exports;
}

function page(preload) {
  const events = new Map();
  class Video {
    paused = false;
    autoplay = true;
    muted = false;
    pauses = 0;
    pause() { this.paused = true; this.pauses++; }
  }
  const document = {
    addEventListener(type, fn, capture) { if (capture === true) events.set(type, fn); },
  };
  load(preload, {
    document, HTMLVideoElement: Video, window: { addEventListener() {} },
    process: { argv: [] }, electron: { webFrame: { executeJavaScript: async () => {} } },
  });
  return { Video, emit: (type, target) => events.get(type)?.({ target }) };
}

test('三个弹幕发送窗口均阻止动态视频播放和重试，复用窗口不影响输入', async () => {
  const configs = [];
  class BrowserWindow extends EventEmitter {
    webContents = { setAudioMuted() {} };
    constructor(config) { super(); configs.push(config); }
    isDestroyed() { return false; }
    isVisible() { return false; }
    async loadURL() { throw new Error('模拟窗口，无网络'); }
  }
  const sender = load(desktop + 'sender.cjs', { electron: { BrowserWindow } });
  for (const platform of ['huya', 'douyu', 'douyin']) {
    await sender.sendDanmaku({ platform, roomId: '1', content: 'test' });
    await sender.sendDanmaku({ platform, roomId: '2', content: 'test' });
  }
  assert.equal(configs.length, 3);
  for (const { webPreferences } of configs) {
    assert.ok(webPreferences.preload);
    const { Video, emit } = page(webPreferences.preload);
    const video = new Video();
    emit('play', video);
    assert.equal(video.paused, true);
    assert.equal(video.autoplay, false);
    assert.equal(video.muted, true);
    video.paused = false;
    emit('play', video);
    assert.equal(video.pauses, 2);
    const input = { value: 'draft' };
    emit('play', input);
    assert.deepEqual(input, { value: 'draft' });
  }
});

test('读取弹幕的影子窗口立即暂停视频，已暂停的元素无需重复操作', () => {
  const { Video, emit } = page(desktop + 'shadow-preload.cjs');
  const video = new Video();
  emit('play', video);
  emit('playing', video);
  assert.equal(video.paused, true);
  assert.equal(video.pauses, 1);
});
