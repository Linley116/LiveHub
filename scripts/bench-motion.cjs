// Run with Electron and a temporary --user-data-dir. No LiveHub server or platform requests.
const { app, BrowserWindow } = require('electron');
const express = require('express');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const n = Number(process.argv.at(-1)) || 300;
const rooms = Array.from({length: n}, (_, i) => {
  const platform = ['huya','bilibili','douyin','douyu'][i%4];
  return { platform, roomId: String(i), key: platform + ':' + i, anchor: '模拟主播 ' + i,
    title: '合成场景 · 很长的标题 '.repeat(4), live: !!(i%3), online: i*71,
    pinned: i < 3, lastChecked: Date.now(), cover: '/cover.svg', avatar: '/cover.svg' };
});
const site = express();
site.get('/cover.svg', (_, res) => res.type('svg').send('<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200"><rect fill="#4b6275" width="360" height="200"/><circle cx="120" cy="100" r="66" fill="#759399"/></svg>'));
site.get('/api/rooms', (_, res) => res.json(rooms));
site.get('/api/accounts', (_, res) => res.json([]));
site.post('/api/rooms/refresh', (_, res) => res.json({rooms, refreshed:n}));
site.get('/api/resolve', (_, res) => res.json({live:false}));
site.use('/api', (_, res) => res.json({}));
site.use(express.static(path.resolve(__dirname, '../web')));

async function measure(kind) {
  const frame = () => new Promise(requestAnimationFrame);
  const el = id => document.getElementById(id);
  let last = await frame(), blank = 0;
  const gaps = [];
  for (let i=0;i<6;i++) {
    if (kind === 'rail') el('railToggle').click();
    if (kind === 'filter') el('platformFilters').children[i%2 ? 0 : 1].click();
    if (kind === 'favorites') el('favToggle').click();
    if (kind === 'panel') el(i%2 ? 'closeAccounts' : 'openAccounts').click();
    const start = last;
    do {
      const t = await frame();
      gaps.push(t-last);
      last = t;
      if (kind === 'scroll') el('catalog').scrollTop += 55;
      if (!el('railToggle').offsetWidth || !el('roomGrid').firstElementChild?.offsetWidth) blank++;
    } while (last-start < 300);
  }
  const sorted = gaps.slice().sort((a,b)=>a-b);
  return { kind, frames:gaps.length, blank, fps:+(1000*gaps.length/gaps.reduce((a,b)=>a+b)).toFixed(1),
    p95:+sorted[Math.ceil(gaps.length*.95)-1].toFixed(1), max:+sorted.at(-1).toFixed(1),
    over25:gaps.filter(x=>x>25).length, hidden:document.hidden };
}

async function verify(win, js) {
  const wc = win.webContents;
  const check = async (code, label) => {
    if (!await js(code)) throw Error(label);
  };
  const total = await js('document.getElementById("roomGrid").offsetHeight');
  await js('document.querySelector("#roomGrid").lastElementChild.scrollIntoView({block:"end"})');
  await wait(450);
  await check('Math.abs(document.getElementById("roomGrid").offsetHeight - '+total+') <= 1', 'deferred card height');
  await check('!!document.querySelector("#roomGrid > :last-child .room-cover-image.is-loaded")', 'last cover');
  await js('document.getElementById("catalog").scrollTop = 0');
  for (let i = 0; i < 4; i++) {
    await js('document.getElementById("railToggle").click()');
    await wait(45);
  }
  await wait(300);
  await check('!document.querySelector(".is-rail") && !document.querySelector("#railToggle").getAnimations().length', 'rail reversal');
  await js('document.getElementById("openAccounts").click()');
  await wait(75);
  await js('document.getElementById("closeAccounts").click()');
  await wait(35);
  await js('document.getElementById("openAccounts").click()');
  await wait(250);
  await check('document.getElementById("accountMask").offsetWidth > 0', 'panel reversal');
  await js('document.getElementById("closeAccounts").click()');
  await wait(250);
  // 静态宽度正常仍可能在动画中裁掉视频。逐帧核对播放器与可绘制区域。
  await js('enterWatchRoom(state.rooms[0]);true');
  await wait(350);
  await check(`(async () => {
    const stage = document.getElementById('watchPlayer');
    const page = document.getElementById('watchPage');
    for (let i = 0; i < 4; i++) {
      document.getElementById('railToggle').click();
      const start = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        const rect = stage.getBoundingClientRect(), bounds = page.getBoundingClientRect();
        if (!rect.width || rect.left < bounds.left - 1 || rect.right > bounds.right + 1) return false;
      } while (performance.now() - start < (i === 1 ? 70 : 300));
    }
    return true;
  })()`, 'player clipped during sidebar transition');
  await check('!document.getElementById("watchPlayer").style.willChange', 'player layer retained');
  await js('stopWatchRoom();true');
  await wait(300);
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await wait(100);
  await js('document.getElementById("railToggle").click();document.getElementById("openAccounts").click()');
  await wait(50);
  await check('hubMotion.reduced && !document.getAnimations().length && !document.getElementById("accountMask").hidden', 'reduced motion');
  await js('document.getElementById("closeAccounts").click();document.getElementById("railToggle").click()');
  // 模拟流的尺寸变化。用真实布局验证宽度受限、高度受限和竖屏三种情形。
  const fitsPlayer = `(() => {
    const stage = document.getElementById('watchPlayer');
    const video = document.getElementById('watchVideo');
    const column = stage.parentElement;
    try {
      for (const [w,h] of [[1920,1080], [1080,1920], [960,544], [0,0]]) {
        Object.defineProperties(video, {
          videoWidth: { configurable: true, value: w },
          videoHeight: { configurable: true, value: h },
        });
        video.dispatchEvent(new Event('resize'));
        const ratio = w && h ? w / h : 16 / 9;
        const expected = innerWidth > 900 ? Math.min(column.clientWidth, column.clientHeight * ratio) : column.clientWidth;
        if (Math.abs(stage.offsetWidth - expected) > 1 ||
            Math.abs(stage.offsetHeight - stage.offsetWidth / ratio) > 1.5) return false;
      }
      return true;
    } finally {
      delete video.videoWidth;
      delete video.videoHeight;
      video.dispatchEvent(new Event('resize'));
    }
  })()`;
  const fits = `document.documentElement.scrollWidth <= innerWidth &&
    ['.catalog','.watch-page','.watch-player','.player-bar','.catalog-tools','.footer-row'].every(s=>{
      const node=document.querySelector(s);
      return node && node.scrollWidth <= node.clientWidth + 1;
    })`;
  for (const width of [320, 390, 720, 721, 820, 900, 901, 1024, 1280, 1550]) {
    win.setContentSize(width, 790);
    await wait(100);
    for (const theme of ['dark', 'light']) {
      await js('setTheme("'+theme+'");true');
      await check('innerWidth === '+width+' && '+fits, 'catalog overflow '+width);
      await js('enterWatchRoom(state.rooms[0]);true');
      await wait(90);
      await check(fits+' && document.getElementById("watchPlayer").offsetHeight > 0', 'watch overflow '+width);
      await check(fitsPlayer, 'player geometry '+width+' '+theme);
      await js('stopWatchRoom();true');
    }
  }
  await js('enterWatchRoom(state.rooms[0]);true');
  await wait(100);
  await check(`(() => {
    const overlay = document.getElementById('danmakuOverlay');
    for (let i = 0; i < 12; i++) spawnOverlay({ content: '测试' });
    const nodes = Array.from(overlay.children);
    return nodes.length > 0 && nodes.length <= 4 &&
      nodes.every(node => getComputedStyle(node).animationName === 'dm-static') &&
      new Set(nodes.map(node => node.style.top)).size === nodes.length;
  })()`, 'static comments');
  wc.debugger.detach();
  console.log('motion checks passed: last cover, reversal, reduced motion, static comments, 10 widths × 2 themes × 2 pages, 4 video sizes');
}

async function run() {
  const server = site.listen(0, '127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const win = new BrowserWindow({width:1280,height:800,show:false,frame:false});
  const wc = win.webContents, js = code => wc.executeJavaScript(code,true);
  const origin = 'http://127.0.0.1:' + server.address().port;
  wc.session.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: /^https?:/.test(url) && new URL(url).origin !== origin });
  });
  const errors = [];
  wc.on('console-message', details => {
    if (details.level === 'error' && /Uncaught/.test(details.message)) errors.push(details.message);
  });
  win.showInactive();
  await win.loadURL(origin);
  await wait(1100);
  if (await js('document.querySelectorAll(\'.room-card\').length') !== n) throw Error('catalog incomplete');
  for (const kind of ['rail','filter','favorites','panel','scroll']) {
    const result = await js('('+measure.toString()+')("'+kind+'")');
    console.log('motion', n, JSON.stringify(result));
    if (result.hidden || result.blank) throw Error('hidden or blank frame');
  }
  await verify(win, js);
  if (errors.length) throw Error(errors[0]);
  server.close();
  app.exit(0);
}
app.whenReady().then(run).catch(e=>{console.error('motion error',e.message);app.exit(1);});
