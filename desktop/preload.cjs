// 桌面端桥：只暴露登录/退出/同步账号这几件事，不开任何 Node 能力。
const { contextBridge, ipcRenderer } = require('electron');

if (process.platform === 'darwin') {
  ipcRenderer.on('livehub:fullscreen-top', (_, top) => {
    document.documentElement?.style.setProperty('--fullscreen-top', top + 'px');
  });
}

// 只上报主播放器的静音播放状态，不向页面开放调度控制权限。
let silentPlayback = false;
function syncSilentPlayback({ target: video, type }) {
  if (video.id !== 'watchVideo') return;
  // 捕获阶段早于页面的暂停处理。等本次事件分发结束，避免瞬时续播时
  // 先收回后台调度再立刻启用，导致 Chromium 重复暂停。
  if (type === 'pause' && silentPlayback && video.paused) {
    setTimeout(() => syncSilentPlayback({ target: video }), 0);
    return;
  }
  const active = !video.paused && !video.ended && !video.error &&
    (video.muted || video.volume === 0);
  if (active === silentPlayback) return;
  silentPlayback = active;
  ipcRenderer.send('livehub:silent-playback', active);
}
for (const event of ['play', 'pause', 'volumechange', 'ended', 'emptied', 'error']) {
  document.addEventListener(event, syncSilentPlayback, true);
}

contextBridge.exposeInMainWorld('livehub', {
  onResume(handler) {
    const listener = () => handler();
    ipcRenderer.on('livehub:resume', listener);
    return () => ipcRenderer.removeListener('livehub:resume', listener);
  },
  onMinimized(handler) {
    const listener = (_, value) => handler(value === true);
    ipcRenderer.on('livehub:minimized', listener);
    return () => ipcRenderer.removeListener('livehub:minimized', listener);
  },
  isDesktop: true,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  platform: process.platform,
  /** 打开该平台的官方登录页，登录成功后主进程会自动把 cookie 同步给本地服务。
   *  传 { reload: true } 时即使窗口已经开着也会重新加载登录页 */
  login: (platform, options) => ipcRenderer.invoke('livehub:login', platform, options),
  /** 退出登录：清空该平台分区下的 cookie，并删掉服务端账号 */
  logout: (platform) => ipcRenderer.invoke('livehub:logout', platform),
  /** 手动再同步一次（登录窗口以外的场景，比如页面刷新后） */
  syncAccount: (platform) => ipcRenderer.invoke('livehub:sync-account', platform),
  /**
   * 抖音弹幕影子窗口：进房间时打开、离开时关闭。
   * 页面自己算签名拿弹幕，主进程把响应体回灌给本地服务解码。
   */
  danmaku: {
    recoverChat: (platform, roomId) => ipcRenderer.send('livehub:recover-chat', String(platform), String(roomId)),
    open: (roomId) => ipcRenderer.invoke('livehub:danmaku-open', String(roomId)),
    recover: (roomId) => ipcRenderer.invoke('livehub:danmaku-recover', String(roomId)),
    close: (roomId) => ipcRenderer.invoke('livehub:danmaku-close', String(roomId)),
    /**
     * 发弹幕。斗鱼/虎牙/抖音的发送必须由真实页面完成（签名与登录态都在页面里），
     * 所以这几个平台由桌面端代发；哔哩哔哩走服务端接口，不需要经过这里。
     */
    send: (payload) => ipcRenderer.invoke('livehub:danmaku-send', payload),
  },
  /** 主题变了通知主进程换窗口底色，避免拉伸窗口时露出另一个主题的颜色 */
  setTheme: (theme) => ipcRenderer.send('livehub:theme', String(theme)),
  onAccountError: handler => {
    const listener = () => handler();
    ipcRenderer.on('livehub:account-error', listener);
    return () => ipcRenderer.removeListener('livehub:account-error', listener);
  },
  onAccountsChanged: (handler) => {
    const listener = (_event, platform) => handler(platform);
    ipcRenderer.on('livehub:accounts-changed', listener);
    return () => ipcRenderer.removeListener('livehub:accounts-changed', listener);
  },
});
