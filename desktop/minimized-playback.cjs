// 静音冷启动时 Chromium 可能在最小化后减慢媒体时钟。
// 只给最小化且正在静音播放的主窗口解除节流，保留有声播放和空闲时的默认调度。
function bindMinimizedPlayback(win) {
  const wc = win.webContents;
  let minimized = false;
  let silentPlayback = false;
  let exempt = false;

  function sync() {
    const next = minimized && silentPlayback;
    if (next === exempt || wc.isDestroyed()) return;
    wc.setBackgroundThrottling(!next);
    exempt = next;
  }

  function setMinimized(value) {
    minimized = value;
    // 解除节流会让 document.hidden 变回 false。先通知页面继续暂停可视探针。
    if (!wc.isDestroyed()) wc.send('livehub:minimized', value);
    sync();
  }

  win.on('minimize', () => setMinimized(true));
  win.on('restore', () => setMinimized(false));
  wc.ipc.on('livehub:silent-playback', (event, active) => {
    if (event.senderFrame !== wc.mainFrame) return;
    silentPlayback = active === true;
    sync();
  });
  function reset() {
    silentPlayback = false;
    sync();
  }
  wc.on('did-navigate', reset);
  wc.on('render-process-gone', reset);
  wc.on('did-finish-load', () => {
    if (minimized) setMinimized(true);
  });
}

module.exports = { bindMinimizedPlayback };
