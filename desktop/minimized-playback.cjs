// 静音冷启动时 Chromium 可能在最小化或完全遮挡后减慢媒体时钟。
// 只给不可见且正在静音播放的主窗口解除节流，保留有声播放和空闲时的默认调度。
function bindMinimizedPlayback(win) {
  const wc = win.webContents;
  let minimized = false;
  let hidden = false;
  let background = false;
  let silentPlayback = false;
  let exempt = false;

  // macOS 切换 Space 会短暂遮挡主窗口。只在进出 HTML 全屏的过渡期
  // 保持前台调度，结束后按最新可见性归还。真正最小化始终优先。
  let transition = null;
  function switchingSpace() {
    clearTimeout(transition);
    transition = setTimeout(() => {
      transition = null;
      updateVisibility();
      sync();
    }, 800);
    sync();
  }
  if (process.platform === 'darwin') {
    win.on('enter-html-full-screen', switchingSpace);
    win.on('leave-html-full-screen', switchingSpace);
    win.once('closed', () => clearTimeout(transition));
  }

  function sync() {
    const next = (transition !== null && !minimized) || (background && silentPlayback);
    if (next === exempt || wc.isDestroyed()) return;
    wc.setBackgroundThrottling(!next);
    exempt = next;
  }

  function updateVisibility() {
    const next = minimized || (hidden && transition === null);
    if (background === next) return;
    background = next;
    // 解除节流会让 document.hidden 变回 false。先通知页面继续暂停可视探针。
    if (!wc.isDestroyed()) wc.send('livehub:minimized', background);
    sync();
  }

  // macOS 完全遮挡也会触发 hide，此时 isVisible() 仍可能为 true。
  // 与最小化分别跟踪，避免先到的 show/restore 提前恢复节流。失焦本身不处理。
  win.on('hide', () => { hidden = true; updateVisibility(); });
  win.on('show', () => { hidden = false; updateVisibility(); });
  win.on('minimize', () => { minimized = true; updateVisibility(); });
  win.on('restore', () => { minimized = false; updateVisibility(); });
  wc.ipc.on('livehub:silent-playback', (event, active) => {
    if (event.senderFrame !== wc.mainFrame) return;
    silentPlayback = active === true;
    sync();
  });
  function reset() {
    clearTimeout(transition);
    transition = null;
    silentPlayback = false;
    updateVisibility();
    sync();
  }
  wc.on('did-navigate', reset);
  wc.on('render-process-gone', reset);
  wc.on('did-finish-load', () => {
    if (background && !wc.isDestroyed()) wc.send('livehub:minimized', true);
  });
}

module.exports = { bindMinimizedPlayback };
