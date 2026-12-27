// node scripts/bench-decoder.cjs <本地 AVC/AAC FLV>。仅输出匿名统计，不读取应用资料。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const electron = require('electron');

function compare() {
  const input = process.argv[2];
  if (!input || !fs.existsSync(input) || !fs.statSync(input).isFile() || fs.statSync(input).size > 64 * 1024 * 1024) {
    throw Error('需要一个不超过 64 MiB 的本地 FLV 样本');
  }
  const clip = fs.readFileSync(input);
  for (const mode of ['default', 'software', 'software', 'default']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livehub-decoder-'));
    try {
      const flags = mode === 'software' ? ['--disable-accelerated-video-decode'] : [];
      const result = spawnSync(electron, [...flags, '--user-data-dir=' + dir, __filename], {
        input: clip, timeout: 45000, killSignal: 'SIGKILL',
        env: { ...process.env, LIVEHUB_DATA_DIR: dir, BENCH_MODE: mode },
      });
      if (result.status !== 0) console.error(result.stdout?.toString().match(/FAIL .*/)?.[0], result.error?.code);
      const line = result.stdout?.toString().split('\n').find(s => s.startsWith('RESULT '));
      if (result.status !== 0 || !line) throw Error('回放失败，请检查样本长度、解码器或桌面环境');
      console.log(line.slice(7));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function replay() {
  const { app, BrowserWindow } = electron;
  await app.whenReady();
  assert.equal(fs.realpathSync(app.getPath('userData')), fs.realpathSync(process.env.LIVEHUB_DATA_DIR));
  const { FlvTagSplitter, proxyHandler } = await import('../server/proxy.js');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const clip = Buffer.concat(chunks);
  assert.equal(clip.toString('ascii', 0, 3), 'FLV');
  const tags = new FlvTagSplitter().push(clip).filter(t => t.type === 8 || t.type === 9);
  const index = tags.findIndex(t => t.type === 9 && t.buf[11] === 0x17 && t.buf[12] === 1);
  assert.ok(index >= 0 && tags.at(-1).ts - tags[index].ts >= 18000);
  const prefix = Buffer.concat([clip.subarray(0, 13), ...tags.slice(0, index).filter(t => t.buf[12] === 0).map(t => t.buf)]);
  // 单独的 Electron 子进程中只允许代理读取这份样本，不向真实 CDN 请求。
  const address = 'https://test.huya.com/sample.flv';
  let opened = false;
  global.fetch = async (url, { signal }) => {
    assert.equal(url, address);
    assert.ok(!opened);
    opened = true;
    let timer;
    const stop = () => clearInterval(timer);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(prefix);
        let cursor = index;
        const start = performance.now();
        const push = () => {
          const until = tags[index].ts + 4400 + 50 * Math.floor((performance.now() - start) / 50);
          const first = cursor;
          while (cursor < tags.length && tags[cursor].ts < until) cursor++;
          if (cursor > first) controller.enqueue(Buffer.concat(tags.slice(first, cursor).map(t => t.buf)));
          if (cursor === tags.length) stop();
        };
        signal.addEventListener('abort', stop, { once: true });
        timer = setInterval(push, 50);
        push();
      },
      cancel: stop,
    });
    return new Response(body, { headers: { 'Content-Type': 'video/x-flv' } });
  };

  const express = require('express');
  const site = express();
  const room = { key: 'huya:1', platform: 'huya', roomId: '1', live: true, anchor: '样本', lastChecked: Date.now() };
  const root = path.resolve(__dirname, '..');
  let firstFrame;
  site.get('/api/rooms', (_, res) => res.json([room]));
  site.get('/api/accounts', (_, res) => res.json([]));
  site.get('/api/resolve', (_, res) => res.json({
    live: true, quality: '0', streams: [{ name: 'FLV', type: 'flv', url: '/api/proxy?p=huya&b=0&u=' + address }],
  }));
  site.get('/api/proxy', (req, res) => proxyHandler(req, res));
  site.post('/api/diagnostics', express.json(), (req, res) => {
    if (req.body.kind === 'first_frame') firstFrame = req.body.totalMs;
    res.json({});
  });
  site.use('/api', (_, res) => res.json({}));
  site.use('/vendor/mpegts.js', express.static(path.join(root, 'node_modules/mpegts.js/dist')));
  site.use(express.static(path.join(root, 'web')));
  const server = site.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  const win = new BrowserWindow({ show: false, focusable: false, width: 1360, height: 810,
    webPreferences: { preload: path.join(root, 'desktop/preload.cjs') } });
  const wc = win.webContents;
  const js = s => wc.executeJavaScript(s, true);
  wc.setAudioMuted(true);
  win.showInactive();
  await win.loadURL('http://127.0.0.1:' + server.address().port);
  let decoder;
  wc.debugger.attach('1.3');
  wc.debugger.on('message', (_, method, data) => {
    if (method !== 'Media.playerPropertiesChanged') return;
    for (const prop of data.properties) {
      if (prop.name === 'kVideoDecoderName' && /^\w+$/.test(prop.value)) decoder = prop.value;
    }
  });
  await wc.debugger.sendCommand('Media.enable');
  for (let i = 0; i < 100 && !await js('state.rooms.length'); i++) await wait(25);
  await js("enterWatchRoom(state.rooms[0], {origin:'card', startAt:performance.now()});true");
  for (let i = 0; i < 200 && firstFrame == null; i++) await wait(25);
  assert.ok(firstFrame != null);
  const sample = await js(`new Promise(resolve => {
    const v = document.querySelector('#watchVideo'), before = v.getVideoPlaybackQuality();
    const start = v.currentTime, seq = player.requestId;
    let waits = 0, seeks = 0;
    v.addEventListener('waiting', () => waits++);
    v.addEventListener('seeking', () => seeks++);
    setTimeout(() => {
      const q = v.getVideoPlaybackQuality();
      resolve({ width: v.videoWidth, height: v.videoHeight, waits, seeks, stable: seq === player.requestId,
        seconds: +(v.currentTime - start).toFixed(3), frames: q.totalVideoFrames - before.totalVideoFrames,
        drops: q.droppedVideoFrames - before.droppedVideoFrames });
    }, 10500);
  })`);
  assert.ok(decoder && sample.stable && sample.frames > 0 && sample.drops >= 0);
  await js('stopWatchRoom();true');
  server.closeAllConnections();
  server.close();
  fs.writeSync(1, 'RESULT ' + JSON.stringify({ mode: process.env.BENCH_MODE, decoder, firstFrame, ...sample }) + '\n');
}

if (process.versions.electron) {
  replay().then(() => electron.app.exit(0), err => {
    fs.writeSync(1, 'FAIL ' + err.name + ' ' + err.stack?.match(/bench-decoder.cjs:\d+/)?.[0] + '\n');
    electron.app.exit(1);
  });
} else {
  compare();
}
