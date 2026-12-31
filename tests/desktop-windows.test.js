import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
const require = createRequire(import.meta.url);

// 运行主进程的窗口逻辑。模拟 Electron 生命周期，让 CI 无需图形环境或真实账号。
function fixture({ display = {}, platform = 'darwin', primary = true, workAreaSize = { width: 1440, height: 843 } } = {}) {
  const windows = [], timers = new Map(), releases = [];
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => primary,
    quit() { this.quitting = true; },
    setAppUserModelId(id) { this.modelId = id; },
    whenReady: () => new Promise(() => {}) });
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), { ipc: new EventEmitter(), setWindowOpenHandler() {} });
      windows.push(this);
    }
    destroy() { this.close(); }
    getBounds() { return this.options; }
    isMinimized() { return !!this.minimized; }
    isVisible() { return !!this.shows; }
    restore() { this.minimized = false; }
    focus() { this.focused = true; }
    moveTop() {}
    isDestroyed() { return !!this.closed; }
    close() { this.closed = true; this.emit('closed'); }
    show() { this.shows = (this.shows || 0) + 1; }
    async loadURL(url) {
      this.url = url;
      assert.ok(!this.closed);
      this.loads = (this.loads || 0) + 1;
    }
  }
  const deps = {
    electron: { app, screen: { getDisplayMatching: () => ({ workAreaSize, ...display }), getPrimaryDisplay: () => ({ workAreaSize }) }, BrowserWindow: Window, session: { fromPartition: partition => ({
      clearStorageData: async () => releases.push(partition),
      clearCache: async () => releases.push('cache'),
    }) } },
    './minimized-playback.cjs': require('../desktop/minimized-playback.cjs'),
    './shadow.cjs': { closeAllShadows: () => releases.push('shadow') },
    './sender.cjs': { closeSender: platform => releases.push(platform), closeAllSenders: () => releases.push('sender') },
  };
  const schedule = (fn, ms) => { timers.set(fn, ms); return fn; };
  const cancel = id => timers.delete(id);
  const env = {
    process: { platform }, AbortController, __dirname: '.', require: name => deps[name] ?? require(name),
    setTimeout: schedule, clearTimeout: cancel, setInterval: schedule, clearInterval: cancel,
  };
  const api = runInNewContext(source + '\n({ buildWindow, createWindow, openLogin, loginWindows, logout, sync: syncAccount, start: () => serverPort = 1 })', env);
  let syncs = 0;
  env.hasAuthCookie = async () => false;
  env.syncAccount = async () => { syncs++; return { ok: true }; };
  const poll = () => [...timers].find(([, ms]) => ms === 1200)?.[0];
  return { ...api, app, env, windows, timers, releases, poll, syncs: () => syncs };
}

test('预建窗口只在服务就绪后导航，首绘只显示一次，关闭后可以重开', async () => {
  const { buildWindow, createWindow, windows } = fixture();
  const win = buildWindow();
  assert.equal(win.options.show, false);
  assert.equal(win.loads, undefined);
  await createWindow(1234, win);
  assert.equal(windows.length, 1);
  assert.equal(win.url, 'http://127.0.0.1:1234/');
  assert.equal(win.shows, undefined);
  win.emit('ready-to-show');
  win.emit('ready-to-show');
  assert.equal(win.shows, 1);
  win.close();
  await createWindow(1234);
  assert.equal(windows[1].url, win.url);
});

test('服务启动前已关闭的预建窗口不再导航', async () => {
  const { buildWindow, createWindow } = fixture();
  const win = buildWindow();
  win.close();
  await createWindow(1234, win);
  assert.equal(win.loads, undefined);
});

test('macOS 首次排版不超出工作区，大屏和其他系统保留默认尺寸', () => {
  for (const [platform, w, h, expected] of [
    ['darwin', 1440, 843, [1440, 843, 1120, 720]],
    ['darwin', 1024, 700, [1024, 700, 1024, 700]],
    ['darwin', 2560, 1440, [1460, 940, 1120, 720]],
    ['linux', 1366, 768, [1460, 940, 1120, 720]],
  ]) {
    const { buildWindow } = fixture({ platform, workAreaSize: { width: w, height: h } });
    const { width, height, minWidth, minHeight } = buildWindow().options;
    assert.deepEqual([width, height, minWidth, minHeight], expected);
  }
});

test('主文档重载、渲染进程退出和关窗均回收后台窗口，页内导航不受影响', async () => {
  const { createWindow, windows, releases } = fixture();
  await createWindow(0);
  const [main] = windows;
  main.webContents.emit('did-navigate-in-page');
  assert.deepEqual(releases, []);
  for (const event of ['did-navigate', 'did-navigate', 'render-process-gone']) {
    main.webContents.emit(event);
    assert.deepEqual(releases.splice(0), ['shadow', 'sender']);
  }
  main.close();
  assert.deepEqual(releases, ['shadow', 'sender']);
});

test('初始登录态检查期间关窗，迟到的结果不会启动轮询或覆盖新窗口', async () => {
  const { env, openLogin, windows, loginWindows, timers } = fixture();
  const gate = Promise.withResolvers();
  env.hasAuthCookie = () => gate.promise;
  const opening = openLogin('douyin');
  windows[0].close();
  assert.equal(loginWindows.size, 0);
  assert.equal(timers.size, 0);
  env.hasAuthCookie = async () => false;
  await openLogin('douyin');
  gate.resolve(false);
  await opening;
  assert.equal(windows[0].loads, undefined);
  assert.equal(loginWindows.get('douyin'), windows[1]);
  windows[1].close();
  assert.equal(timers.size, 0);
});

test('轮询等待期间手动关窗只同步一次，旧轮询不会重新安排关窗', async () => {
  const { env, openLogin, windows, timers, poll, syncs } = fixture();
  await openLogin('huya');
  const gate = Promise.withResolvers();
  env.hasAuthCookie = () => gate.promise;
  const checking = poll()();
  windows[0].close();
  gate.resolve(true);
  await checking;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(syncs(), 1);
  assert.equal(timers.size, 0);
});

test('新登录成功后自动关窗，复用已完成的同步并释放全部定时器', async () => {
  const { env, openLogin, windows, timers, poll, syncs, loginWindows } = fixture();
  await openLogin('huya');
  env.hasAuthCookie = async () => true;
  await poll()();
  const [close] = [...timers].find(([, ms]) => ms === 600);
  timers.delete(close);
  close();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(windows[0].closed);
  assert.equal(syncs(), 1);
  assert.equal(loginWindows.size, 0);
  assert.equal(timers.size, 0);
});

test('打开前已有登录态时不自动关窗，手动关闭仍会同步', async () => {
  const { env, openLogin, windows, timers, poll, syncs } = fixture();
  env.hasAuthCookie = async () => true;
  await openLogin('huya');
  assert.equal(poll(), undefined);
  assert.equal(windows[0].loads, 1);
  windows[0].close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(syncs(), 1);
  assert.equal(timers.size, 0);
});

test('同步过程中手动关闭，不会留下延迟关窗任务', async () => {
  const { env, openLogin, windows, timers, poll } = fixture();
  await openLogin('huya');
  const gate = Promise.withResolvers();
  env.hasAuthCookie = async () => true;
  let calls = 0;
  env.syncAccount = () => { calls++; return gate.promise; };
  const checking = poll()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  windows[0].close();
  gate.resolve({ ok: true });
  await checking;
  assert.equal(calls, 1);
  assert.equal(timers.size, 0);
});

for (const platform of ['bilibili', 'huya', 'douyu', 'douyin']) {
  test(platform + ' 退出时只清理对应分区，关登录窗和迟到同步不恢复账号', async () => {
    const { env, start, openLogin, windows, releases, logout, sync, syncs } = fixture();
    start();
    await openLogin(platform);
    const gate = Promise.withResolvers();
    env.exportCookie = () => gate.promise;
    const methods = [];
    env.fetch = async (_, opts) => { methods.push(opts.method); return { ok: true }; };
    const late = sync(platform);
    await logout(platform);
    gate.resolve('sessionid=fixture; yyuid=fixture; SESSDATA=fixture; acf_uid=fixture');
    assert.equal(await late, null);
    assert.ok(windows[0].isDestroyed());
    assert.equal(syncs(), 0);
    assert.deepEqual(methods, ['DELETE']);
    assert.deepEqual(releases, [platform, ...(platform === 'douyin' ? ['shadow'] : []), 'persist:' + platform, 'cache']);
  });
}

test('服务端删除失败时桌面端不报告成功，不清空分区', async () => {
  const { env, start, logout, releases } = fixture();
  start();
  env.fetch = async () => ({ ok: false });
  await assert.rejects(logout('huya'), /退出失败/);
  assert.deepEqual(releases, ['huya']);
});

test('最小化主窗口的静音播放解除节流，暂停、恢复、重载、崩溃均归还', async () => {
  const f = fixture();
  await f.createWindow(0);
  const win = f.windows[0];
  const wc = win.webContents;
  const changes = [], notices = [];
  Object.assign(wc, {
    mainFrame: {}, isDestroyed: () => false,
    send: (channel, value) => notices.push([channel, value]),
    setBackgroundThrottling: value => changes.push(value),
  });
  const report = (active, senderFrame = wc.mainFrame) =>
    wc.ipc.emit('livehub:silent-playback', { senderFrame }, active);
  win.emit('minimize');
  report(true, {});
  assert.deepEqual(changes, []);
  report(true);
  report(true);
  report(false);
  report(true);
  win.emit('restore');
  assert.deepEqual(changes, [false, true, false, true]);
  assert.deepEqual(notices, [['livehub:minimized', true], ['livehub:minimized', false]]);
  changes.length = 0;
  win.emit('minimize');
  wc.emit('did-navigate');
  wc.emit('did-finish-load');
  assert.deepEqual(notices.at(-1), ['livehub:minimized', true]);
  report(true);
  wc.emit('render-process-gone');
  assert.deepEqual(changes, [false, true, false, true]);
});

test('主窗口完全遮挡与最小化可交叠，失焦、暂停和有声播放保留节流', async () => {
  const f = fixture();
  await f.createWindow(0);
  const win = f.windows[0];
  const wc = win.webContents;
  const changes = [], notices = [];
  Object.assign(wc, {
    mainFrame: {}, isDestroyed: () => false,
    send: (_, value) => notices.push(value),
    setBackgroundThrottling: value => changes.push(value),
  });
  const report = active => wc.ipc.emit('livehub:silent-playback', { senderFrame: wc.mainFrame }, active);
  win.emit('blur');
  report(true);
  assert.deepEqual(changes, []);
  win.emit('hide');
  win.emit('hide');
  win.emit('minimize');
  win.emit('show');
  assert.deepEqual(changes, [false]);
  win.emit('restore');
  report(false);
  win.emit('hide');
  assert.deepEqual(changes, [false, true]);
  // 已遮挡时开始静音播放。重载后仍要同步后台状态，但不继承播放。
  report(true);
  wc.emit('did-navigate');
  wc.emit('did-finish-load');
  assert.deepEqual(changes, [false, true, false, true]);
  report(true);
  win.emit('minimize');
  win.emit('restore');
  assert.equal(changes.at(-1), false);
  win.emit('show');
  assert.deepEqual(changes, [false, true, false, true, false, true]);
  assert.deepEqual(notices, [true, false, true, true, false]);
});

test('预加载仅传递主视频静音播放的状态变化，零音量、结束和错误也处理', () => {
  const events = new EventEmitter();
  const reports = [];
  const deferred = [];
  const ipcRenderer = Object.assign(new EventEmitter(), { send: (...args) => reports.push(args) });
  const contextBridge = { exposeInMainWorld() {} };
  runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    require: () => ({ ipcRenderer, contextBridge }), process,
    setTimeout: fn => deferred.push(fn),
    document: { addEventListener: (type, fn, capture) => {
      assert.equal(capture, true);
      events.on(type, fn);
    } },
  });
  const target = { id: 'other', muted: true, volume: 1, paused: false };
  function emit(type, patch) {
    Object.assign(target, patch);
    events.emit(type, { type, target });
  }
  emit('play', {});
  emit('volumechange', { id: 'watchVideo', paused: true });
  assert.deepEqual(reports, []);
  emit('play', { paused: false });
  emit('volumechange', { volume: 0, muted: false });
  emit('volumechange', { volume: 0.5 });
  emit('volumechange', { volume: 0 });
  // 最小化引发系统暂停，页面在同一事件内恢复，不应切换两次调度。
  emit('pause', { paused: true });
  emit('play', { paused: false });
  deferred.shift()();
  assert.equal(reports.length, 3);
  emit('pause', { paused: true });
  deferred.shift()();
  assert.equal(reports.at(-1)[1], false);
  emit('play', { paused: false });
  emit('ended', { ended: true });
  emit('play', { ended: false });
  emit('error', { error: {} });
  assert.deepEqual(reports, [true, false, true, false, true, false, true, false]
    .map(value => ['livehub:silent-playback', value]));
});

test('桌面服务桥接同房间的早到播放结果、监听和失效检查', () => {
  const { env } = fixture();
  const names = ['preparePlayback', 'liveWaitMs', 'recentLive', 'watchLive',
    'getPlayback', 'playbackSession', 'playbackState', 'isBlocked'];
  const shadow = Object.fromEntries(names.map(name => [name, () => name]));
  const bridge = env.desktopPlaybackBridge(shadow);
  for (const name of names) assert.equal(bridge[name], shadow[name], name);
});

test('macOS 全屏过渡忽略瞬时遮挡，真实最小化优先，恢复正常后台调度', () => {
  const code = readFileSync(new URL('../desktop/minimized-playback.cjs', import.meta.url), 'utf8');
  const timers = new Set();
  const attach = runInNewContext(code + '\nbindMinimizedPlayback', {
    process: { platform: 'darwin' }, module: {},
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const win = new EventEmitter();
  const notices = [], throttle = [];
  const wc = win.webContents = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(), isDestroyed: () => false,
    send: (_, value) => notices.push(value),
    setBackgroundThrottling: value => throttle.push(value),
  });
  attach(win);
  const expire = () => {
    assert.equal(timers.size, 1);
    const [fn] = timers;
    timers.delete(fn);
    fn();
  };
  win.emit('enter-html-full-screen');
  win.emit('hide');
  win.emit('show');
  win.emit('leave-html-full-screen');
  expire();
  assert.deepEqual(notices, []);
  assert.deepEqual(throttle, [false, true]);
  win.emit('enter-html-full-screen');
  win.emit('hide');
  expire();
  assert.deepEqual(notices, [true]);
  win.emit('show');
  win.emit('leave-html-full-screen');
  win.emit('minimize');
  assert.deepEqual(notices, [true, false, true]);
  assert.equal(throttle.at(-1), true);
  wc.emit('did-navigate');
  assert.equal(timers.size, 0);
  win.emit('restore');
  win.emit('enter-html-full-screen');
  wc.emit('render-process-gone');
  assert.equal(timers.size, 0);
  assert.equal(throttle.at(-1), true);
});

test('Windows 高缩放工作区保留原生窗口控件，登录页也不越过任务栏', async () => {
  const f = fixture({ platform: 'win32', workAreaSize: { width: 1024, height: 600 } });
  const main = f.buildWindow().options;
  assert.deepEqual([main.width, main.height, main.minWidth, main.minHeight], [1024, 600, 800, 520]);
  assert.equal(main.titleBarStyle, 'default');
  assert.equal(main.trafficLightPosition, undefined);
  assert.equal(main.autoHideMenuBar, true);
  await f.openLogin('douyin');
  assert.equal(f.windows[1].options.height, 600);
  assert.equal(f.windows[1].options.autoHideMenuBar, true);
});

test('Windows 二次启动唤回主窗口，新进程退出，任务栏 ID 与安装器一致', async () => {
  const f = fixture({ platform: 'win32' });
  assert.equal(f.app.modelId, require('../package.json').build.appId);
  f.start();
  await f.createWindow(1);
  const main = f.windows[0];
  main.emit('ready-to-show');
  main.minimized = true;
  f.app.emit('second-instance');
  assert.equal(main.minimized, false);
  assert.equal(main.focused, true);
  assert.equal(f.windows.length, 1);
  assert.equal(fixture({ platform: 'win32', primary: false }).app.quitting, true);
});

test('Mac 播放器全屏留在当前桌面，退出、重载和渲染进程异常均归还窗口', () => {
  const f = fixture({ display: { internal: true, bounds: { y: -956 }, workArea: { y: -923 } } });
  const win = f.buildWindow();
  win.webContents.setBackgroundThrottling = () => {};
  assert.equal(win.options.webPreferences.disableHtmlFullscreenWindowResize, true);
  const actions = [];
  let native = false, simple = false;
  win.isFullScreen = () => native;
  win.isSimpleFullScreen = () => simple;
  win.setSimpleFullScreen = value => { simple = value; actions.push(value); };
  win.webContents.isDestroyed = () => false;
  win.webContents.isCrashed = () => false;
  win.webContents.send = (channel, value) => {
    assert.equal(channel, 'livehub:fullscreen-top');
    actions.push(value);
  };
  for (const event of ['leave-html-full-screen', 'did-navigate', 'render-process-gone']) {
    win.emit('enter-html-full-screen');
    win.emit('enter-html-full-screen');
    (event === 'leave-html-full-screen' ? win : win.webContents).emit(event);
    win.emit('leave-html-full-screen');
    assert.deepEqual(actions.splice(0), [33, true, false, 0]);
  }
  native = true;
  win.emit('enter-html-full-screen');
  win.emit('leave-html-full-screen');
  assert.deepEqual(actions, []);
  native = false;
  simple = true;
  win.emit('enter-html-full-screen');
  win.emit('leave-html-full-screen');
  assert.deepEqual(actions, []);
  for (const platform of ['win32', 'linux']) {
    const other = fixture({ platform }).buildWindow();
    assert.equal(other.options.webPreferences.disableHtmlFullscreenWindowResize, false);
    assert.equal(other.listenerCount('enter-html-full-screen'), process.platform === 'darwin' ? 1 : 0);
  }
});

test('Mac 预加载将全屏安全区传给页面，退出时复位', () => {
  const ipcRenderer = new EventEmitter();
  const changes = [];
  runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    process: { platform: 'darwin', versions: {} },
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld() {} } }),
    document: {
      addEventListener() {},
      documentElement: { style: { setProperty: (...args) => changes.push(args) } },
    },
  });
  ipcRenderer.emit('livehub:fullscreen-top', {}, 33);
  ipcRenderer.emit('livehub:fullscreen-top', {}, 0);
  assert.deepEqual(changes, [['--fullscreen-top', '33px'], ['--fullscreen-top', '0px']]);
});
