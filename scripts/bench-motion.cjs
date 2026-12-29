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
  await check('document.querySelector(".brand img").naturalWidth > 0', 'brand icon');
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
    const video = document.getElementById('watchVideo');
    const column = stage.parentElement;
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: column.clientWidth },
      videoHeight: { configurable: true, value: column.clientHeight },
    });
    setFitMode('auto');
    for (let i = 0; i < 4; i++) {
      document.getElementById('railToggle').click();
      const start = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        const rect = stage.getBoundingClientRect(), bounds = page.getBoundingClientRect();
        if (!rect.width || rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
            rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) return false;
      } while (performance.now() - start < (i === 1 ? 70 : 300));
    }
    delete video.videoWidth;
    delete video.videoHeight;
    syncPlayerAspect();
    return true;
  })()`, 'player clipped during sidebar transition');
  await check('!document.getElementById("watchPlayer").style.willChange', 'player layer retained');
  await check(`(() => {
    const input = document.getElementById('searchInput');
    const results = document.getElementById('searchResults');
    const previous = state.currentRoom.key;
    input.value = '模拟主播 1';
    input.dispatchEvent(new Event('input'));
    const ok = !results.hidden && results.childElementCount > 0 && !state.query && previous === state.currentRoom.key;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    return ok && results.hidden;
  })()`, 'search while watching');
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
  for (const height of [590, 740, 820]) {
    win.setContentSize(1200, height);
    await wait(80);
    await check(`(() => {
      const list = document.getElementById('streamerList');
      list.scrollTop = 260;
      document.getElementById('catalog').scrollTop = 1200;
      const nodes = [list.children[Math.min(5, list.childElementCount - 1)].firstElementChild, document.querySelector('.fav-items .creator-avatar'),
        document.getElementById('roomGrid').children[Math.min(24, state.rooms.length - 1)]];
      const before = nodes.map(el => el.getBoundingClientRect());
      const toggle = document.getElementById('railToggle');
      toggle.click();
      const stable = nodes.every((el, i) => {
        const rect = el.getBoundingClientRect();
        return Math.abs(rect.y - before[i].y) < 1 && (i === 2 || rect.x === before[i].x);
      });
      toggle.click();
      return stable;
    })()`, 'scroll anchor '+height);
  }
  await check(`(() => {
    const dialog = document.getElementById('importDialog');
    document.getElementById('openImport').click();
    const focused = dialog.open && document.activeElement.id === 'addInput';
    document.getElementById('closeImport').click();
    return focused && !dialog.open;
  })()`, 'import dialog');
  await check(`(() => {
    const toggle = document.getElementById('creatorToggle');
    const fav = document.getElementById('favToggle');
    const list = document.getElementById('streamerList');
    const original = fav.getAttribute('aria-expanded');
    const footer = document.querySelector('.roster-footer').offsetTop;
    toggle.click();
    if (!list.inert || fav.getAttribute('aria-expanded') !== original) return false;
    fav.click();
    if (!list.inert || toggle.getAttribute('aria-expanded') !== 'false') return false;
    fav.click();
    renderSidebar();
    if (!list.inert || document.querySelector('.roster-footer').offsetTop !== footer) return false;
    toggle.click();
    return !list.inert && toggle.getAttribute('aria-expanded') === 'true' &&
      document.getElementById('creatorCount').textContent === list.childElementCount + ' 位';
  })()`, 'independent sidebar groups');
  const fitsPlayer = `(() => {
    const stage = document.getElementById('watchPlayer');
    const video = document.getElementById('watchVideo');
    const column = stage.parentElement;
    const quality = document.getElementById('qualityBtn');
    quality.textContent = '超高清原画 1080P60';
    quality.disabled = false;
    try {
      for (const [w,h] of [[1920,1080], [1080,1920], [960,544], [0,0]]) {
        Object.defineProperties(video, {
          videoWidth: { configurable: true, value: w },
          videoHeight: { configurable: true, value: h },
        });
        video.dispatchEvent(new Event('resize'));
        const ratio = w && h ? w / h : 16 / 9;
        const bar = document.getElementById('playerBar');
        const form = document.getElementById('danmakuForm').getBoundingClientRect();
        const bounds = stage.getBoundingClientRect();
        if (Math.abs(form.left + form.width / 2 - bounds.left - bounds.width / 2) > 1) return false;
        const controls = [...bar.querySelectorAll('.player-icon, #volumeRange, #volumeValue, #qualityBtn, .player-composer')]
          .map(node => node.getBoundingClientRect()).filter(rect => rect.width);
        if (controls.some((a, i) => a.left < bounds.left || a.right > bounds.right ||
          controls.slice(i+1).some(b => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom))) return false;
        const overlay = document.getElementById('danmakuOverlay').getBoundingClientRect();
        if (Math.abs(overlay.width - Math.min(bounds.width, bounds.height * ratio)) > 1 ||
            Math.abs(overlay.left + overlay.right - bounds.left - bounds.right) > 1 ||
            Math.abs(overlay.height - Math.min(bounds.height, bounds.width / ratio)) > 1) return false;
        if (h > w) {
          const controlsRect = bar.getBoundingClientRect();
          const media = video.getBoundingClientRect();
          if (!stage.classList.contains('is-portrait') || !media.height ||
              Math.abs(media.bottom - bounds.bottom) > 1 || Math.abs(media.top - bounds.top) > 1 ||
              getComputedStyle(bar).position !== 'absolute' || getComputedStyle(bar).backgroundImage !== 'none' ||
              Math.abs(controlsRect.width - bounds.width) > 1 ||
              Math.abs(stage.offsetWidth - column.clientWidth) > 1 ||
              getComputedStyle(video).objectFit !== 'contain') return false;
          if (stage.clientWidth >= 660 && Math.abs(form.y + form.height/2 - controlsRect.y - controlsRect.height/2) > 1) return false;
          continue;
        }
        if (stage.classList.contains('is-portrait')) return false;
        const expected = innerWidth > 900 ? Math.min(column.clientWidth, column.clientHeight * ratio) : column.clientWidth;
        if (Math.abs(stage.offsetWidth - expected) > 1 ||
            Math.abs(stage.offsetHeight - stage.offsetWidth / ratio) > 1.5) return false;
      }
      return true;
    } finally {
      quality.textContent = '自动';
      quality.disabled = true;
      delete video.videoWidth;
      delete video.videoHeight;
      video.dispatchEvent(new Event('resize'));
    }
  })()`;
  const toolbarFits = `(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const brand = rect('.app-bar .brand'), search = rect('.search-box'), add = rect('#openImport');
    const box = rect('#sortSelect'), arrow = rect('.sort-picker svg');
    const left = search.left - brand.right, right = add.left - search.right;
    return (!brand.width || (left > 0 && Math.abs(left - right) < 1)) &&
      box.right - arrow.right >= 10 && Math.abs(box.top + box.height/2 - arrow.top - arrow.height/2) < 1 &&
      document.elementFromPoint(arrow.left + 7, arrow.top + 7)?.id === 'sortSelect';
  })()`;
  const toggleFits = `(() => {
    const button = document.getElementById('railToggle');
    const rect = button.getBoundingClientRect();
    const sidebar = document.getElementById('roster').getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const closed = innerWidth <= 720 && button.getAttribute('aria-expanded') === 'false';
    return Math.abs((closed ? rect.left : x) - sidebar.right) <= 1 &&
      Math.abs(y - sidebar.top - sidebar.height / 2) <= 1 &&
      button.contains(document.elementFromPoint(x,y));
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
      await js('document.getElementById("catalog").scrollTop = 0');
      await check(toolbarFits, 'toolbar spacing '+width);
      await js('document.documentElement.classList.add("mac")');
      await check(toolbarFits, 'mac toolbar spacing '+width);
      await js('document.documentElement.classList.remove("mac")');
      await check(toggleFits, 'sidebar handle '+width);
      await js('document.getElementById("railToggle").click()');
      await check(toggleFits, 'sidebar handle toggled '+width);
      await js('document.getElementById("railToggle").click()');
      if (width <= 720) await check(`(() => {
        const button = document.getElementById('railToggle');
        button.click();
        const shown = !document.getElementById('roster').inert && document.getElementById('catalog').inert;
        document.querySelector('.drawer-shade').click();
        return shown && document.getElementById('roster').inert && !document.getElementById('catalog').inert;
      })()`, 'drawer '+width);
      await js('enterWatchRoom(state.rooms[0]);true');
      await wait(90);
      await check(fits+' && document.getElementById("watchPlayer").offsetHeight > 0', 'watch overflow '+width);
      await check(`(() => {
        const stage = document.getElementById('watchPlayer');
        const settings = document.getElementById('openDanmakuSettings');
        const fit = document.getElementById('fitVideo');
        setFitMode(undefined);
        if (fitMode !== 'contain' || stage.classList.contains('is-fill')) return false;
        setFitMode('auto');
        if (document.getElementById('fitLabel').textContent !== '智能裁剪') return false;
        const volume = document.getElementById('volumeRange');
        const label = document.getElementById('volumeValue');
        const labelWidth = label.offsetWidth;
        for (const value of ['0.07', '0.56', '1', '0']) {
          volume.value = value;
          volume.dispatchEvent(new Event('input'));
          if (label.textContent !== Math.round(Number(value) * 100) + '%' || label.offsetWidth !== labelWidth) return false;
        }
        fit.click();
        if (document.getElementById('fitPop').hidden || !document.getElementById('qualityPop').hidden) return false;
        document.querySelector('[data-fit="cover"]').click();
        const filled = getComputedStyle(document.getElementById('watchVideo')).objectFit === 'cover';
        fit.click();
        document.querySelector('[data-fit="contain"]').click();
        settings.click();
        const pop = document.getElementById('danmakuPop').getBoundingClientRect();
        const rect = stage.getBoundingClientRect();
        settings.click();
        const selected = document.querySelector('.creator-nav.is-selected');
        return filled && pop.height && pop.top >= rect.top && pop.right <= rect.right && pop.left >= rect.left &&
          !selected.querySelector('.nav-dot').offsetWidth && selected.querySelector('.now-playing').offsetWidth > 0;
      })()`, 'player actions '+width);
      await check(toggleFits, 'watch sidebar handle '+width);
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
  await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await wait(100);
  await check(`(() => {
    const layer = document.getElementById('danmakuOverlay');
    layer.replaceChildren();
    const node = spawnOverlay({ content: '测试弹幕' });
    const animation = node.getAnimations()[0];
    animation.pause();
    const bounds = layer.getBoundingClientRect();
    animation.currentTime = 0;
    const start = node.getBoundingClientRect().left;
    animation.currentTime = animation.effect.getTiming().duration;
    const end = node.getBoundingClientRect().right;
    const middle = animation.effect.getTiming().duration / 2;
    animation.currentTime = middle;
    const stage = document.getElementById('watchPlayer');
    stage.style.setProperty('--source-ratio', '0.5625');
    const resized = layer.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const centered = Math.abs(rect.left + rect.right - resized.left - resized.right) < 1;
    const same = node.getAnimations()[0] === animation;
    stage.style.removeProperty('--source-ratio');
    setDanmakuOverlay(false);
    return centered && same && !layer.childElementCount && animation.playState === 'idle' &&
      Math.abs(start - bounds.right) < 1 && Math.abs(end - bounds.left) < 1;
  })()`, 'danmaku travels exactly across video');
  wc.debugger.detach();
  console.log('motion checks passed: last cover, scroll anchors, drawer, controls, reversal, reduced motion, static comments, 10 widths × 2 themes × 2 pages, 4 video sizes');
}

// 隔离合成画面，以固定速率注入本地消息。统计渲染进程，不访问直播平台。
async function benchDanmaku(win, js) {
  const wc = win.webContents;
  wc.debugger.attach('1.3');
  const command = method => wc.debugger.sendCommand(method);
  await command('Performance.enable');
  const sample = async () => {
    const { metrics } = await command('Performance.getMetrics');
    const m = Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
    const proc = app.getAppMetrics().find(x => x.pid === wc.getOSProcessId());
    return { time: m.Timestamp, cpu: proc.cpu.cumulativeCPUUsage, heap: m.JSHeapUsedSize, rss: proc.memory.workingSetSize };
  };
  await js(`(async()=>{
    catalog.hidden=true;watchPage.hidden=false;setDanmakuOverlay(true);
    const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;
    const ctx=canvas.getContext('2d');let x=0;
    window.paintTimer=setInterval(()=>{ctx.fillStyle='#182623';ctx.fillRect(0,0,1280,720);
      ctx.fillStyle='#588669';ctx.fillRect((x+=5)%1280,200,80,80)},40);
    watchVideo.muted=true;watchVideo.srcObject=canvas.captureStream(25);await watchVideo.play();
  })()`);
  await wait(500);
  await command('HeapProfiler.collectGarbage');
  const before = await sample();
  const result = await js(`(async()=>{
    const q=watchVideo.getVideoPlaybackQuality(),start=performance.now();
    let last=start, sent=0, shown=0, peak=0, overlaps=0;
    const gaps=[];
    while(sent<6000){
      await new Promise(requestAnimationFrame);
      const now=performance.now();gaps.push(now-last);last=now;
      while(sent<Math.min(6000,Math.floor(now-start))){
        if(spawnOverlay({content:'模拟弹幕'.repeat(1+sent%3)}))shown++;
        sent++;
      }
      peak=Math.max(peak,danmakuOverlay.childElementCount);
      if(gaps.length%30===0){
        const rects=Array.from(danmakuOverlay.children,n=>n.getBoundingClientRect());
        rects.forEach((a,i)=>rects.slice(i+1).forEach(b=>{
          if(a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom)overlaps++;
        }));
      }
    }
    const end=watchVideo.getVideoPlaybackQuality();
    return {sent,shown,peak,overlaps,p95:gaps.sort((a,b)=>a-b)[Math.floor(.95*gaps.length)],
      long:gaps.filter(x=>x>25).length,frames:end.totalVideoFrames-q.totalVideoFrames,
      drops:end.droppedVideoFrames-q.droppedVideoFrames};
  })()`);
  const during = await sample();
  const left = await js(`(()=>{clearInterval(paintTimer);watchVideo.srcObject.getTracks().forEach(t=>t.stop());
    watchVideo.srcObject=null;setDanmakuOverlay(false);return danmakuOverlay.childElementCount})()`);
  await wait(300);
  await command('HeapProfiler.collectGarbage');
  const after = await sample();
  wc.debugger.detach();
  console.log(JSON.stringify({ ...result, left, cpuPct:100*(during.cpu-before.cpu)/(during.time-before.time),
    rssKiB:during.rss,heapDelta:after.heap-before.heap }));
  if (!result.frames || !result.shown || left || result.peak>41) throw Error('invalid danmaku run');
}

async function run() {
  const server = site.listen(0, '127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const win = new BrowserWindow({width:1280,height:800,show:false,frame:false,webPreferences:{partition:'motion-test'}});
  const wc = win.webContents, js = code => wc.executeJavaScript(code,true);
  const origin = 'http://127.0.0.1:' + server.address().port;
  wc.session.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: /^https?:/.test(url) && new URL(url).origin !== origin });
  });
  const errors = [];
  wc.on('console-message', details => {
    if (details.level === 'error' && /Uncaught/.test(details.message)) errors.push(details.message);
  });
  if (process.argv.includes('--danmaku')) win.show(); else win.showInactive();
  await win.loadURL(origin);
  await wait(1100);
  if (await js('document.querySelectorAll(\'.room-card\').length') !== n) throw Error('catalog incomplete');
  if (process.argv.includes('--danmaku')) {
    await benchDanmaku(win, js);
    server.close();
    return app.exit(0);
  }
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
