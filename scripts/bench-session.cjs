// 本地 WebM 经过原生 video 分支，测进房与切台的首帧记录，不代表 HLS 网络性能。
const { app, BrowserWindow } = require('electron');
const express = require('express');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');

async function clip() {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 180;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(25);
  const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
  const blob = new Promise(resolve => recorder.ondataavailable = e => resolve(e.data));
  recorder.start();
  for (let i = 0; i < 25; i++) {
    ctx.fillStyle = 'hsl(' + i * 10 + ' 50% 50%)';
    ctx.fillRect(0, 0, 320, 180);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  recorder.stop();
  stream.getTracks().forEach(t => t.stop());
  return URL.createObjectURL(await blob);
}

async function run() {
  const rooms = ['1', '2'].map(roomId => ({
    key: 'huya:' + roomId, platform: 'huya', roomId, live: true, anchor: '模拟', lastChecked: Date.now(),
  }));
  const samples = [];
  let url;
  const site = express();
  site.get('/vendor/hls.js/hls.min.js', (_, res) => res.type('js').send('// native video'));
  site.get('/api/rooms', (_, res) => res.json(rooms));
  site.post('/api/rooms/refresh', (_, res) => res.json({ rooms }));
  site.get('/api/accounts', (_, res) => res.json([]));
  site.get('/api/resolve', (_, res) => res.json({ live: true, streams: [{ name: '模拟', type: 'hls', url }] }));
  site.post('/api/diagnostics', express.json(), (req, res) => {
    if (req.body.kind === 'first_frame') samples.push(req.body);
    res.json({});
  });
  site.use('/api', (_, res) => res.json({}));
  site.use(express.static(path.resolve(__dirname, '../web')));
  const server = site.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  // --inactive 使用普通非活动窗口。--hidden 在起播前隐藏它，复用正式版调度。
  // 不在切台前额外等待 paint，以免掩盖快速拆流时的 GPU 异常。
  const hidden = process.argv.includes('--hidden');
  const inactive = hidden || process.argv.includes('--inactive');
  const win = new BrowserWindow({
    show: false, focusable: !inactive,
    webPreferences: {
      partition: 'session-bench', offscreen: !inactive, backgroundThrottling: inactive,
      preload: inactive ? path.resolve(__dirname, '../desktop/preload.cjs') : undefined,
    },
  });
  if (inactive) require('../desktop/minimized-playback.cjs').bindMinimizedPlayback(win);
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: new URL(url).origin !== origin && !url.startsWith('data:') });
  });
  const js = code => wc.executeJavaScript(code, true);
  let gpuExits = 0;
  app.on('child-process-gone', (_, details) => {
    if (details.type === 'GPU') gpuExits++;
  });
  let paints = 0;
  wc.on('paint', () => paints++);
  if (inactive) win.showInactive();
  await win.loadURL(origin);
  url = await js('(' + clip + ')()');
  if (hidden) {
    win.hide();
    await wait(500);
    assert.ok(await js('document.hidden && isDocumentHidden()'));
  }
  const counts = { attempts: 0, success: 0, failure: 0, timeout: 0, cancelled: 0 };
  for (let i = 0; i <= 6; i++) {
    counts.attempts++;
    const before = samples.length;
    await js('enterWatchRoom(state.rooms[' + i%2 + ']);true');
    if (i === 6) {
      await js('stopWatchRoom();true');
      counts.cancelled++;
      break;
    }
    const end = Date.now() + 4000;
    while (samples.length === before && Date.now() < end) {
      if (await js('document.querySelector("video")?.error != null || document.querySelector("#playerMessage").classList.contains("is-error")')) break;
      await wait(20);
    }
    if (inactive || samples.length === before) {
      const snapshot = await js(`(() => {
        const v = document.getElementById('watchVideo');
        const q = v.getVideoPlaybackQuality();
        return {
          hidden: document.hidden, background: isDocumentHidden(), focused: document.hasFocus(), ready: v.readyState,
          time: v.currentTime, paused: v.paused, ended: v.ended, error: v.error?.code ?? null,
          total: q.totalVideoFrames, dropped: q.droppedVideoFrames,
          decoded: v.webkitDecodedFrameCount ?? null, presented: player.frameStats?.presented ?? null,
          pending: !!player.firstFrameSession,
        };
      })()`);
      console.log('diagnosis', JSON.stringify({ index: i, recorded: samples.length > before, ...snapshot }));
      if (hidden && samples.length > before) {
        assert.ok(snapshot.background && !wc.getBackgroundThrottling());
        assert.equal(snapshot.presented, null);
      }
    }
    if (samples.length > before) counts.success++;
    else if (Date.now() >= end) counts.timeout++;
    else counts.failure++;
    if (i%2) await js('stopWatchRoom();true');
  }
  await wait(300);
  for (const key of ['prepMs','resolveMs','waitMs','totalMs']) {
    const values = samples.map(s => s[key]).filter(Number.isFinite).sort((a,b) => a-b);
    const p = q => values[Math.ceil(values.length*q)-1] ?? null;
    const mid = Math.floor(values.length / 2);
    const median = !values.length ? null : values.length % 2 ? values[mid] : (values[mid-1] + values[mid]) / 2;
    counts[key] = { n: values.length, median: median == null ? null : +median.toFixed(2), p95: p(.95) };
  }
  console.log('session', JSON.stringify({ ...counts, gpuExits }));
  assert.equal(gpuExits, 0);
  console.log('frames', JSON.stringify(samples.map(({prepMs,resolveMs,waitMs,totalMs}) => [prepMs,resolveMs,waitMs,totalMs])));
  if (!inactive) assert.ok(paints > 0);
  assert.ok(samples.every(s => s.method === 'rvfc'));
  assert.equal(counts.success, 6);
  assert.equal(samples.length, 6);
  assert.ok(await js('!state.currentRoom && !player.firstFrameSession && !document.querySelector("video").getAttribute("src")'));
  if (inactive) assert.ok(wc.getBackgroundThrottling());
  server.close();
  app.exit(0);
}
setTimeout(() => { console.error('session benchmark timed out'); app.exit(1); }, 45000).unref();
app.whenReady().then(run).catch(e => { console.error(e.message); app.exit(1); });
