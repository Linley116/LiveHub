// Electron 离线交互回归。仅使用临时浏览器资料与回环模拟接口。
const electron = require('electron');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const express = require('express');
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');

// 由 Node 等待 Electron 完全退出，再清理 Chromium 退出时写入的缓存。
if (!process.versions.electron) {
  const profile = mkdtempSync(path.join(tmpdir(), 'livehub-ui-'));
  try {
    const child = require('node:child_process').spawnSync(electron,
      ['--user-data-dir=' + profile, __filename], {stdio:'inherit', timeout:60000});
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(profile, {recursive:true,force:true,maxRetries:3});
  }
  return;
}
const { app, BrowserWindow } = electron;
if (!app.commandLine.hasSwitch('user-data-dir')) throw Error('请通过 node scripts/check-experience.cjs 启动');

const site = express();
function roomIdentity(i) {
  const platform = ['huya','huya','bilibili','douyin','douyu'][i % 5];
  return {platform, key:platform + ':' + i};
}
const rooms = Array.from({length: 24}, (_, i) => ({
  ...roomIdentity(i), roomId: String(i), anchor: '模拟主播' + i,
  lastChecked: Date.now(), live: true, title: '很长的直播间标题'.repeat(12),
}));
let reads = 0;
let failAccounts = false;
site.get('/api/rooms', (_, res) => {
  reads++;
  if (reads === 1) res.sendStatus(503);
  else res.json(reads === 2 ? [] : rooms);
});
site.get('/api/accounts', (_, res) => failAccounts ? res.sendStatus(503) :
  res.json([{platform:'huya',name:'虎牙',loggedIn:true}]));
site.delete('/api/rooms/:key', (req, res) => req.params.key === rooms[0].key ? res.sendStatus(503) : res.json({}));
site.get('/api/resolve', (_, res) => res.json({live:false}));
site.get('/api/danmaku/stream', (req, res) => {
  res.type('text/event-stream');
  res.write('event: status\ndata: ' + JSON.stringify({read:req.query.room === '1'}) + '\n\n');
});
site.use('/api', (_, res) => res.json({}));
site.use(express.static(path.resolve(__dirname, '../web')));

async function check(url) {
  const win = new BrowserWindow({show:false, webPreferences:{backgroundThrottling:false}});
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest((details, done) => done({cancel: !details.url.startsWith(url)}));
  const run = code => wc.executeJavaScript(code).catch(error => { throw new Error(code,{cause:error}); });
  const expect = async code => {
    for (let i = 0; i < 60; i++) {
      if (await run(code)) return;
      await wait(40);
    }
    assert.fail(code);
  };
  await win.loadURL(url);
  await expect("emptyAction.textContent === '重新读取'");
  await run('emptyAction.click()');
  await expect("emptyAction.textContent === '添加直播间' && !catalogEmpty.hidden");
  await run("emptyAction.click()");
  await expect('importDialog.open && document.activeElement === addInput');
  await win.loadURL(url);
  await run(`
    window.key = (key, options = {}) => document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', {key, bubbles:true, cancelable:true, ...options}));
    void (window.search = value => {
      searchInput.focus();
      searchInput.value = value;
      searchInput.dispatchEvent(new Event('input'));
    });
  `);
  await expect('state.rooms.length === 24 && catalogEmpty.hidden');
  for (const [w,h] of [[320,568],[390,844],[720,360],[820,640],[1280,800],[1680,960]]) {
    win.setContentSize(w,h);
    await expect('innerWidth === ' + w);
    for (const theme of ['dark','light']) {
      await run(`document.documentElement.dataset.theme='${theme}'; openImport.click()`);
      await wait(180);
      const overflow = await run(`[...document.querySelectorAll('.app-bar,.catalog,.catalog-tools,#importDialog,.import-input')]
        .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.id||el.className)`);
      assert.deepEqual(overflow, [], w + ' ' + theme + ' overflow ' + overflow);
      await run('closeImport.click()');
    }
  }
  console.log('布局通过，6 种尺寸 × 2 种主题');
  await run("openImport.click(); addInput.value='  '; addForm.requestSubmit()");
  await expect('!!addError.textContent && document.activeElement === addInput');
  await run("closeImport.click(); document.querySelector('[data-platform=douyin]').click()");
  await run("search('不存在'); emptyAction.click()");
  await expect("!state.query && catalogEmpty.hidden && document.activeElement === searchInput");
  await run("search('模拟'); key('Enter',{isComposing:true})");
  await expect('!location.hash');
  await run("key('Enter')");
  await expect('!!state.currentRoom');
  await expect('toggleOverlay.disabled');
  await run("key('d')");
  await expect('!player.overlay');
  await run("key('k',{ctrlKey:true}); search('模拟'); key('ArrowDown')");
  await expect("searchInput.getAttribute('aria-activedescendant') === 'match-1'");
  await run("window.nextRoom = searchResults.children[1].hash; key('Enter')");
  await expect("location.hash === nextRoom && searchResults.hidden && state.currentRoom.key === 'huya:1'");
  await expect('!toggleOverlay.disabled && player.overlay');
  // 用实际布局命中测试，覆盖加载提示、错误提示和控制栏内的图标。
  await run("showPlayerMessage('正在连接直播流…'); bumpPlayerBar()");
  await expect("playerMessage.getBoundingClientRect().width > 0 && getComputedStyle(playerMessage).visibility === 'visible'");
  const targets = await run(`(() => {
    const hit = (el, fraction = 0.5) => {
      const r = el.getBoundingClientRect();
      const target = document.elementFromPoint(r.x + r.width * fraction, r.y + r.height * fraction);
      return target?.closest('button')?.id || target?.id;
    };
    const result = [hit(playerMessage, 0.3), hit(playerMessageText), hit(playerMessage.querySelector('.loading-mark'))];
    showPlayerMessage('正在自动重连…', 'error');
    const errorText = hit(playerMessageText);
    showQualityHint('正在切换线路');
    // 线路提示与控制栏有重叠，比较同一坐标显示和隐藏提示时的实际目标。
    const box = qualityHint.getBoundingClientRect();
    const underHint = () => document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    const visibleTarget = underHint();
    showQualityHint('');
    return [...result, errorText, visibleTarget === underHint(), hit(togglePlay), hit(toggleFullscreen)];
  })()`);
  assert.deepEqual(targets.slice(0, 4), Array(4).fill('watchVideo'));
  assert.deepEqual(targets.slice(4), [true, 'togglePlay', 'toggleFullscreen']);
  await run("window.overlayBefore = player.overlay; search('d'); key('d'); key('Escape')");
  await expect("overlayBefore === player.overlay && !searchInput.value");
  await run("searchInput.blur(); key('d')");
  await expect("overlayBefore !== player.overlay");
  await run("volumeRange.value='0.05'; volumeRange.dispatchEvent(new Event('input')); key('ArrowDown'); key('m')");
  await expect("watchVideo.volume === 0.05 && !watchVideo.muted");
  await run("fitVideo.click(); key('Escape')");
  await expect("fitPop.hidden && document.activeElement === fitVideo");
  for (const [w,h] of [[320,568],[390,844],[720,360],[820,640],[1280,800],[1680,960]]) {
    win.setContentSize(w,h);
    await expect('innerWidth === ' + w);
    await run('fitVideo.click()');
    await wait(250);
    const fits = await run(`[fitPop, toggleFullscreen, togglePlay].every(el => {
      const box = el.getBoundingClientRect(), stage = watchPlayer.getBoundingClientRect();
      return box.width > 0 && box.left >= stage.left - 1 && box.right <= stage.right + 1 &&
        box.top >= stage.top - 1 && box.bottom <= stage.bottom + 1;
    })`);
    assert.ok(fits, '播放器控件越界 ' + w);
    await run("key('Escape')");
  }
  console.log('搜索、输入保护、切台、音量、弹幕和菜单通过');
  await run("location.hash='#/'");
  await expect("!state.currentRoom");
  await run("document.getElementById('openAccounts').click()");
  await expect("!refreshAccounts.disabled");
  failAccounts = true;
  await run('refreshAccounts.click()');
  await expect("accountFootNote.textContent.includes('失败')");
  await run('clearAll.click()');
  await expect('document.activeElement === modalCancel');
  await run("key('Escape')");
  await expect("confirmModal.hidden && !accountMask.hidden && state.rooms.length === 24");
  await run('clearAll.click(); modalConfirm.click()');
  await expect("state.rooms.length === 1 && state.rooms[0].key === 'huya:0'");
  await run("key('Escape')");
  await expect("accountMask.hidden && !document.querySelector('.hub-shell').inert");
  console.log('账号刷新失败、嵌套取消、部分删除失败通过');
}

app.whenReady().then(() => {
  const server = site.listen(0,'127.0.0.1', async () => {
    let code = 0;
    try { await check('http://127.0.0.1:' + server.address().port + '/'); }
    catch (error) { console.error(error); code = 1; }
    finally {
      server.close();
      for (const win of BrowserWindow.getAllWindows()) win.destroy();
      app.exit(code);
    }
  });
});
