// LiveHub 桌面端主进程：内嵌启动本地服务，主窗口加载同一个 Web UI。
// 账号登录走独立的平台登录窗口（persist 分区），登录成功后把 cookie 同步给本地服务，
// 之后自研播放器取流、弹幕连接都用这份登录态。
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, shell, session, nativeImage, screen, powerMonitor } = require('electron');
const shadow = require('./shadow.cjs');

/** 数据目录：打包后指到 userData，开发时是仓库里的 data/ */
let dataDir = null;
const sender = require('./sender.cjs');
const isWindows = process.platform === 'win32';

const UA =
  (isWindows ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' :
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ') + 'AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PLATFORMS = ['bilibili', 'huya', 'douyu', 'douyin'];

const PLATFORM_META = {
  bilibili: {
    name: '哔哩哔哩',
    loginUrl: 'https://passport.bilibili.com/login',
    domain: 'bilibili.com',
    authCookies: ['SESSDATA'],
  },
  huya: {
    name: '虎牙',
    loginUrl: 'https://www.huya.com/',
    domain: 'huya.com',
    authCookies: ['yyuid', 'udb_uid'],
  },
  douyu: {
    name: '斗鱼',
    loginUrl: 'https://www.douyu.com/',
    domain: 'douyu.com',
    authCookies: ['acf_uid', 'acf_auth'],
  },
  douyin: {
    name: '抖音',
    loginUrl: 'https://www.douyin.com/',
    domain: 'douyin.com',
    authCookies: ['sessionid', 'sessionid_ss'],
    // 首页要再点一下「登录」才弹二维码，这里让打开即到位
    loginEntryWords: ['登录'],
    // 面板里二维码和验证码是并排的，窗口窄了右侧会被截断（实测 520 不够）
    loginSize: { width: 740, height: 860 },
  },
};

let mainWindow = null;
let httpServer = null;
let serverPort = null;
const loginWindows = new Map();

/**
 * 固定端口，不要再用 0 让系统随机分配。
 * localStorage / Cookie 是按 origin（含端口）隔离的，端口每次都变的话，
 * 每次启动对浏览器来说都是个全新的站点，之前存的偏好和服务端 session 全对不上。
 * 端口被别的进程占着就顺延一位，全被占了才退回随机。
 */
const DESKTOP_PORTS = Array.from({ length: 10 }, (_, i) => 8756 + i);

function desktopPlaybackBridge(shadow) {
  return {
    preparePlayback: shadow.preparePlayback,
    liveWaitMs: shadow.liveWaitMs,
    recentLive: shadow.recentLive,
    watchLive: shadow.watchLive,
    getPlayback: shadow.getPlayback,
    playbackSession: shadow.playbackSession,
    playbackState: shadow.playbackState,
    isBlocked: shadow.isBlocked,
    fetchPicture: (url, options) => session.defaultSession.fetch(url, { ...options, credentials: 'omit' }),
  };
}

/** 把 Express 起在固定端口；偶发占用则顺延，实在不行才随机 */
async function bootServer() {
  const entry = pathToFileURL(path.join(__dirname, '..', 'server', 'index.js')).href;
  const mod = await import(entry);
  const douyinShadow = desktopPlaybackBridge(shadow);
  let conflictError = null;
  for (const port of DESKTOP_PORTS) {
    try {
      const started = await mod.startServer({ port, douyinShadow });
      httpServer = started.server;
      if (port !== DESKTOP_PORTS[0]) {
        console.warn(`[server] 默认端口 ${DESKTOP_PORTS[0]} 被占用，改用 ${started.port}`);
      }
      return started.port;
    } catch (err) {
      if (err?.code !== 'EADDRINUSE') throw err;
      conflictError = err;
    }
  }
  // 连续 10 个都被占：仍要能起来，代价是这次偏好不会被记住
  console.warn(
    '[server] 端口 8756-8765 均被占用，回退到随机端口；本次会话的观看偏好将无法跨启动保留',
    conflictError?.message || '',
  );
  const started = await mod.startServer({ port: 0, douyinShadow });
  httpServer = started.server;
  return started.port;
}

/** cookie 是否属于该平台的域名 */
function cookieBelongs(platform, cookie) {
  const host = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
  const base = PLATFORM_META[platform].domain;
  return host === base || host.endsWith(`.${base}`);
}

/** 导出该平台分区下的整份 cookie，形如 "a=1; b=2" */
async function exportCookie(platform) {
  const ses = session.fromPartition(`persist:${platform}`);
  const cookies = await ses.cookies.get({});
  return cookies
    .filter((cookie) => cookie.value && cookieBelongs(platform, cookie))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

async function hasAuthCookie(platform) {
  const ses = session.fromPartition(`persist:${platform}`);
  const cookies = await ses.cookies.get({});
  const names = PLATFORM_META[platform].authCookies;
  return cookies.some(
    (cookie) => names.includes(cookie.name) && cookie.value && cookieBelongs(platform, cookie),
  );
}

async function serverAccounts() {
  if (!serverPort) return [];
  const res = await fetch(`http://127.0.0.1:${serverPort}/api/accounts`);
  return res.json();
}

const accountEpoch = new Map();
const loggingOut = new Map();
function releasePlatform(platform) {
  sender.closeSender(platform);
  if (platform === 'douyin') shadow.closeAllShadows();
}

// 匿名设备字段不能覆盖已有的登录态。一次同步只使用一份分区快照。
async function syncAccount(platform) {
  if (loggingOut.has(platform)) return null;
  accountEpoch.get(platform)?.abort();
  const epoch = new AbortController();
  accountEpoch.set(platform, epoch);
  if (!serverPort) return null;
  const cookie = await exportCookie(platform);
  if (!cookie) return null;

  const names = new Set(cookie.split('; ').map(pair => pair.split('=', 1)[0]));
  if (!PLATFORM_META[platform].authCookies.some(name => names.has(name))) {
    const existing = await serverAccounts();
    if (existing.find((item) => item.platform === platform)?.cookieCount) return null;
  }

  if (accountEpoch.get(platform) !== epoch) return null;
  const res = await fetch(`http://127.0.0.1:${serverPort}/api/accounts/${platform}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookie }),
    signal: epoch.signal,
  });
  const data = await res.json();
  if (accountEpoch.get(platform) !== epoch) return null;
  if (!res.ok) throw new Error(data.error || `同步失败（${res.status}）`);
  mainWindow?.webContents.send('livehub:accounts-changed', platform);
  return data;
}

async function syncAllAccounts() {
  for (const platform of PLATFORMS) {
    try {
      await syncAccount(platform);
    } catch (err) {
      console.error(`[accounts] ${platform} 同步失败:`, err.message);
    }
  }
}

/** URL 是否还在该平台的站点内 */
function isPlatformPage(platform, url) {
  try {
    const host = new URL(url).hostname.replace(/^\./, '').toLowerCase();
    const base = PLATFORM_META[platform].domain;
    return host === base || host.endsWith(`.${base}`);
  } catch {
    return false;
  }
}

/**
 * 把窗口可靠地带到前台。
 * 这是「第二次点登录打不开」的根因：focus() 对隐藏或最小化的窗口不生效，
 * 必须自己 show()/restore()，否则用户点了登录什么也不会出现。
 */
function revealWindow(win) {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (win.isVisible()) win.focus();
  else win.show(); // show() 会自带聚焦
  // macOS 上窗口还可能藏在别的 App 后面，要把整个应用拉到前台
  if (process.platform === 'darwin') app.focus({ steal: true });
  else win.moveTop();
}

/** 登录页加载不出来时的兜底页，避免用户对着白屏 */
function loginFailurePage(meta, reason) {
  const html = `<!doctype html><meta charset="utf-8">
  <body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#14161b;color:#d7dae2;font:14px/1.7 -apple-system,'PingFang SC',sans-serif">
    <div style="max-width:340px;text-align:center">
      <div style="font-size:15px;font-weight:600;margin-bottom:8px">打不开 ${meta.name} 的登录页</div>
      <div style="color:#8b90a0;font-size:12.5px">${reason}</div>
      <div style="color:#8b90a0;font-size:12.5px;margin-top:12px">
        检查网络后，回到 LiveHub 再点一次「登录」。
      </div>
    </div></body>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * 抖音这类首页不会直接显示二维码，要先点一下「登录」才弹出面板（试过
 * /passport/ 这种直链，会被 ERR_FAILED 拒掉），这里帮忙点开。
 */
function autoOpenLoginPanel(win, platform) {
  const words = PLATFORM_META[platform].loginEntryWords;
  if (!words) return () => {};
  let tries = 0;
  const timer = setInterval(async () => {
    if (win.isDestroyed() || tries >= 8) return clearInterval(timer);
    tries += 1;
    try {
      // 已经登录就停止，别把登录后的页面再点乱
      if (await hasAuthCookie(platform)) return clearInterval(timer);
      const clicked = await win.webContents.executeJavaScript(`(() => {
        if (document.querySelector('[class*="qrcode" i], [class*="qr-code" i]')) return 'panel-open';
        const words = ${JSON.stringify(words)};
        const hit = [...document.querySelectorAll('a, button, [role="button"], span, div')].find((node) => {
          const text = (node.innerText || node.textContent || '').trim();
          if (!text || text.length > 10) return false;
          if (!words.some((word) => text === word || text.startsWith(word))) return false;
          if (node.offsetParent === null) return false;
          const rect = node.getBoundingClientRect();
          if (rect.top < 0 || rect.width < 24 || rect.height < 16) return false;
          return getComputedStyle(node).visibility !== 'hidden';
        });
        if (!hit) return null;
        hit.click();
        return 'clicked';
      })()`);
      if (clicked) clearInterval(timer);
    } catch {
      /* 页面还在跳转，下一轮再试 */
    }
  }, 1200);
  return () => clearInterval(timer);
}

/** 打开平台官方登录页；检测到登录 cookie 后自动同步并关窗 */
async function openLogin(platform, options = {}) {
  const meta = PLATFORM_META[platform];
  if (!meta) return { ok: false, error: '未知平台' };
  if (loggingOut.has(platform)) await loggingOut.get(platform);
  const wantReload = Boolean(options.reload);

  // 窗口还在（可能上一次卡在空白页，或被 window.open 带到了别的站点）：
  // 复用它，必要时重新导航回登录页——这正是「第二次点登录没反应」的场景
  const existing = loginWindows.get(platform);
  if (existing && !existing.isDestroyed()) {
    revealWindow(existing);
    const current = existing.webContents.getURL();
    if (wantReload || !isPlatformPage(platform, current)) {
      existing.loadURL(meta.loginUrl).catch(() => {});
      return { ok: true, reused: true, reloaded: true };
    }
    return { ok: true, reused: true };
  }

  const win = new BrowserWindow({
    ...fitWindow(meta.loginSize?.width || 620, meta.loginSize?.height || 780, 420, 560,
      isWindows ? windowsWorkArea(mainWindow) : null),
    ...(isWindows ? { autoHideMenuBar: true } : {}),
    title: `登录 ${meta.name}`,
    parent: mainWindow || undefined,
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      partition: `persist:${platform}`,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  loginWindows.set(platform, win);

  // 抖音首页很重，网络慢时 ready-to-show 迟迟不来，窗口会一直不显示。
  // 加个兜底：超时就直接显示，宁可看到加载中也别让用户以为没反应。
  let shown = false;
  const markShown = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
  };
  win.once('ready-to-show', () => {
    clearTimeout(showFallback);
    markShown();
  });
  const showFallback = setTimeout(() => {
    clearTimeout(showFallback);
    markShown();
  }, 1500);

  win.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    // -3 = 加载被中断（用户或代码主动取消），不用提示
    if (!isMainFrame || code === -3 || win.isDestroyed()) return;
    console.error(`[login] ${platform} 加载失败: ${desc} (${code}) ${url}`);
    clearTimeout(showFallback);
    markShown();
    win.loadURL(loginFailurePage(meta, `${desc}（${code}）`)).catch(() => {});
  });

  // 平台的登录页偶尔会 window.open 出扫码窗 / 验证码页，默认在当前窗口里打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url || url === 'about:blank') return { action: 'deny' };
    if (url.startsWith('http://') || url.startsWith('https://')) {
      win.loadURL(url).catch(() => {});
      return { action: 'deny' };
    }
    // 自定义协议（各类 App 唤起）交给系统，自己加载会直接失败
    if (!isWindows) shell.openExternal(url);
    return { action: 'deny' };
  });

  const stopAutoClick = autoOpenLoginPanel(win, platform);
  let timer, closeTimer, loginSync;

  // 初始登录态检查也可能尚未返回就关窗，必须在第一次 await 前绑定清理。
  win.once('closed', async () => {
    clearInterval(timer);
    clearTimeout(closeTimer);
    clearTimeout(showFallback);
    stopAutoClick();
    if (loginWindows.get(platform) !== win) return;
    loginWindows.delete(platform);
    const epoch = accountEpoch.get(platform);
    // 手动关窗补同步，自动关窗复用刚才的同步任务，避免反复重启播放器。
    try {
      const synced = await loginSync?.catch(() => null);
      if (!synced && accountEpoch.get(platform) === epoch) await syncAccount(platform);
    } catch {
      if (!loggingOut.has(platform)) mainWindow?.webContents.send('livehub:account-error', platform);
    }
  });

  // 已登录时用户可能想换号，保留窗口直到手动关闭。
  const hadAuthAtStart = await hasAuthCookie(platform).catch(() => false);
  if (win.isDestroyed()) return { ok: true, closed: true };

  if (!hadAuthAtStart) {
    timer = setInterval(async () => {
      const loggedIn = await hasAuthCookie(platform).catch(() => false);
      if (!loggedIn || win.isDestroyed() || loginSync) return;
      clearInterval(timer);
      loginSync = syncAccount(platform);
      try {
        await loginSync;
      } catch {
        mainWindow?.webContents.send('livehub:account-error', platform);
        return;
      }
      if (win.isDestroyed()) return;
      closeTimer = setTimeout(() => {
        if (!win.isDestroyed()) win.close();
      }, 600);
    }, 1200);
  }

  win.loadURL(meta.loginUrl).catch((err) => {
    if (win.isDestroyed()) return;
    console.error(`[login] ${platform} 初始加载失败:`, err.message);
    clearTimeout(showFallback);
    markShown();
    win.loadURL(loginFailurePage(meta, err.message)).catch(() => {});
  });
  return { ok: true };
}

/** 退出登录：清空该平台分区的 cookie，并删掉服务端账号 */
async function logout(platform) {
  if (!PLATFORMS.includes(platform)) throw Error('未知平台');
  if (loggingOut.has(platform)) return loggingOut.get(platform);
  accountEpoch.get(platform)?.abort();
  accountEpoch.delete(platform);
  const task = clearPlatform(platform).finally(() => loggingOut.delete(platform));
  loggingOut.set(platform, task);
  return task;
}

async function clearPlatform(platform) {
  const login = loginWindows.get(platform);
  loginWindows.delete(platform);
  if (login && !login.isDestroyed()) login.destroy();
  releasePlatform(platform);
  if (!serverPort) throw Error('本地服务未就绪');
  const res = await fetch(`http://127.0.0.1:${serverPort}/api/accounts/${platform}`, { method: 'DELETE' });
  if (!res.ok) throw Error('账号退出失败，请检查数据目录并重试');
  const ses = session.fromPartition(`persist:${platform}`);
  await ses.clearStorageData();
  await ses.clearCache();
  mainWindow?.webContents.send('livehub:accounts-changed', platform);
  return { ok: true };
}

function registerIpc(ingestPush) {
  ipcMain.handle('livehub:login', (_event, platform, options) =>
    openLogin(String(platform), options || {}),
  );
  ipcMain.handle('livehub:logout', (_event, platform) => logout(String(platform)));
  ipcMain.handle('livehub:sync-account', (_event, platform) => syncAccount(String(platform)));
  // 主题切换后同步窗口底色：拉伸窗口时露出的底色不能还是另一个主题的
  ipcMain.on('livehub:theme', (_event, theme) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setBackgroundColor(theme === 'light' ? '#f1f2f5' : '#0f1115');
  });
  shadow.registerShadowIpc(ingestPush);
  sender.registerSenderIpc();
}

/**
 * 开发模式（npm run desktop）是直接用 electron 二进制跑起来的，Dock / 任务栏
 * 显示的是 Electron 自己的图标 —— build/icon.icns 只有在「打包」时才会被写进 .app。
 * 这里在运行时补上图标，让开发模式看到的也是 LiveHub 图标。
 * 打包后 .app 自带 icns，且 build/ 不会打进包里（files 里已排除），
 * 因此找不到文件时会返回 null，不覆盖原生图标。
 */
function appIconPath() {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icon.png'),
    path.join(__dirname, 'assets', 'icon.png'),
  ];
  return candidates.find((file) => fs.existsSync(file)) || null;
}

function closeRoomWindows() {
  shadow.closeAllShadows();
  sender.closeAllSenders();
}

// Electron 的 workAreaSize 已按系统缩放折算为逻辑像素。登录窗口跟随主窗口所在屏幕。
function windowsWorkArea(parent) {
  return (parent ? screen.getDisplayMatching(parent.getBounds()) : screen.getPrimaryDisplay()).workAreaSize;
}

function fitWindow(width, height, minWidth, minHeight, area) {
  if (area) {
    width = Math.min(width, area.width);
    height = Math.min(height, area.height);
  }
  return { width, height, minWidth: Math.min(minWidth, width), minHeight: Math.min(minHeight, height) };
}

function initialWindowSize() {
  if (isWindows) return fitWindow(1460, 940, 800, 520, windowsWorkArea());
  const area = process.platform === 'darwin' ? screen.getPrimaryDisplay().workAreaSize : null;
  return fitWindow(1460, 940, 1120, 720, area);
}

// 让 HTML 全屏继续管理播放器、弹幕和 Esc，窗口在当前桌面展开，
// 避开切换 Space 时 AppKit 用静态截图覆盖实时视频的过渡动画。
function bindPlayerFullscreen(win) {
  const wc = win.webContents;
  let expanded = false;
  win.on('enter-html-full-screen', () => {
    if (expanded || win.isFullScreen() || win.isSimpleFullScreen()) return;
    // 当前桌面全屏会延伸到内屏摄像头区域，预留主窗口所在屏幕的顶部安全区。
    const display = screen.getDisplayMatching(win.getBounds());
    const top = display.internal ? Math.max(0, display.workArea.y - display.bounds.y) : 0;
    wc.send('livehub:fullscreen-top', top);
    win.setSimpleFullScreen(true);
    expanded = true;
  });
  function restore() {
    if (!expanded || win.isDestroyed()) return;
    expanded = false;
    win.setSimpleFullScreen(false);
    if (!wc.isDestroyed() && !wc.isCrashed()) wc.send('livehub:fullscreen-top', 0);
  }
  win.on('leave-html-full-screen', restore);
  wc.on('did-navigate', restore);
  wc.on('render-process-gone', restore);
}

function buildWindow() {
  const iconPath = appIconPath();
  mainWindow = new BrowserWindow({
    ...initialWindowSize(),
    backgroundColor: '#0f1115',
    title: 'LiveHub',
    // Windows / Linux 任务栏图标；macOS 的 Dock 图标走下面的 app.dock.setIcon
    ...(iconPath ? { icon: iconPath } : {}),
    show: false,
    // Windows 保留系统按钮、贴靠布局和原生缩放边框。
    ...(isWindows ? { titleBarStyle: 'default', autoHideMenuBar: true } : {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 17 },
    }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      disableHtmlFullscreenWindowResize: process.platform === 'darwin',
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,   // 已移除「平台官方页」内嵌，不再需要 webview 权限
      spellcheck: false,
    },
  });

  require('./minimized-playback.cjs').bindMinimizedPlayback(mainWindow);
  if (process.platform === 'darwin') bindPlayerFullscreen(mainWindow);
  // 主文档重载或崩溃后，旧页面无法再请求关闭后台窗口。页内路由不触发 did-navigate。
  mainWindow.webContents.on('did-navigate', closeRoomWindows);
  mainWindow.webContents.on('render-process-gone', closeRoomWindows);
  mainWindow.once('closed', () => {
    closeRoomWindows();
    mainWindow = null;
  });

  return mainWindow;
}

async function createWindow(port, win = buildWindow()) {
  if (win.isDestroyed()) return;
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });

  // 站外链接交给系统浏览器，不在应用里乱开窗
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${port}/`)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  await win.loadURL(`http://127.0.0.1:${port}/`);
}

/**
 * 打包后 .app 内部是只读的（且在 /Applications 下），
 * 所以把数据目录指到 userData：关注列表和账号 cookie 都写这里，升级重装不会丢。
 * 必须在 import server 之前设好——服务端模块在加载时就会读这个环境变量。
 */
function prepareDataDir() {
  const dir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dir, { recursive: true });
  process.env.LIVEHUB_DATA_DIR = dir;
  dataDir = dir;

  // 首次启动：把打包时带上的关注列表铺进去（只含房间，不含任何账号 cookie）
  const rooms = path.join(dir, 'rooms.json');
  const seed = path.join(__dirname, '..', 'seed', 'rooms.json');
  if (!fs.existsSync(rooms) && !fs.existsSync(rooms + '.bak') && fs.existsSync(seed)) {
    try {
      fs.copyFileSync(seed, rooms);
    } catch (err) {
      console.error('[seed] 关注列表初始化失败:', err.message);
    }
  }
  return dir;
}

// 第二次启动仅唤回原窗口，避免两个服务同时写同一份主播库。
const primaryInstance = !isWindows || app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
else if (isWindows) {
  app.setAppUserModelId('com.livehub.desktop');
  app.on('second-instance', () => {
    if (mainWindow && serverPort) revealWindow(mainWindow);
  });
}

if (primaryInstance) app.whenReady().then(async () => {
  prepareDataDir();

  // macOS：开发模式下 Dock 会显示 Electron 图标，这里换成 LiveHub 图标。
  // 打包后由 .app 自带的 icon.icns 提供，此时文件不存在会静默跳过。
  if (process.platform === 'darwin' && app.dock) {
    const iconPath = appIconPath();
    if (iconPath) {
      const image = nativeImage.createFromPath(iconPath);
      if (!image.isEmpty()) app.dock.setIcon(image);
    }
  }

  // 平台原页 / 登录窗口的登录态按 partition 落地，第二次进来还是已登录
  for (const platform of PLATFORMS) {
    const ses = session.fromPartition(`persist:${platform}`);
    ses.setUserAgent(UA);
  }

  try {
    // 先启动隐藏窗口的渲染进程，与本地服务加载重叠。IPC 就绪后再导航。
    const initialWindow = buildWindow();
    serverPort = await bootServer();
    shadow.setServerPort(serverPort);
    sender.setServerPort(serverPort);
    const { onSessionChange } = await import('../server/lib/session.js');
    onSessionChange(releasePlatform);
    // 发送窗口首次打开时用服务端保存的 cookie 补齐分区：
    // 用户若是「浏览器模式粘贴 cookie」登录的，persist 分区里其实没有登录态
    sender.setCookieSource((platform) => {
      try {
        const file = path.join(dataDir || path.join(__dirname, '..', 'data'), 'accounts.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return data?.[platform]?.cookie || '';
      } catch {
        return '';
      }
    });
    const { ingestPush } = await import('../server/danmaku/douyin.js');
    registerIpc(ingestPush);
    const { recoverDanmaku, resumeDouyuChat } = await import('../server/danmaku/hub.js');
    ipcMain.on('livehub:recover-chat', (event, platform, roomId) => {
      if (event.sender === mainWindow?.webContents) recoverDanmaku(platform, roomId);
    });
    powerMonitor.on('resume', () => {
      resumeDouyuChat();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('livehub:resume');
    });
    await createWindow(serverPort, initialWindow);
    // 上次登录留下的 cookie 再推一次，保证服务端和 session 一致
    syncAllAccounts().catch(() => {});
  } catch (err) {
    console.error('启动失败:', err);
    app.quit();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && serverPort) createWindow(serverPort);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  closeRoomWindows();
  httpServer?.close();
  httpServer = null;
});
