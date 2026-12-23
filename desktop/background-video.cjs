// 只在弹幕辅助窗口加载。静音不会阻止平台播放器持续解码。
// 媒体事件不冒泡，使用捕获阶段也能处理页面后来插入或重新播放的视频。
function pauseVideo({ target }) {
  if (!(target instanceof HTMLVideoElement)) return;
  target.autoplay = false;
  target.muted = true;
  if (!target.paused) target.pause();
}

document.addEventListener('play', pauseVideo, true);
document.addEventListener('playing', pauseVideo, true);
