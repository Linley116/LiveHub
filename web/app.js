/* LiveHub: 本地主播目录、应用内单房间播放器与弹幕面板。 */
const $ = (selector, root = document) => root.querySelector(selector);

const PLATFORM = {
  bilibili: { name: '哔哩哔哩', short: 'B站', color: '#fb7299' },
  huya: { name: '虎牙', short: '虎牙', color: '#ff9a22' },
  douyu: { name: '斗鱼', short: '斗鱼', color: '#ff7d32' },
  douyin: { name: '抖音', short: '抖音', color: '#25d8d2' },
};

const IS_DESKTOP = !!window.livehub?.isDesktop;

const state = {
  libraryError: false,
  rooms: [],
  platform: 'all',
  query: '',
  sort: 'live',
  adding: false,
  currentRoom: null,
  refreshing: false,
  manualRefresh: false,
  refreshSpinning: false,
  lastRefreshAt: 0,
  accounts: [],
  douyuLoginExpired: false,
  theme: 'follow',   // follow | light | dark
  rail: false,       // 侧栏折叠成 64px 头像轨
  favCollapsed: false, // 特别关注区是否收起
};

const player = {
  hls: null,
  flv: null,
  streams: [],
  get requestId() { return playback.requestId; },
  overlay: false,
  qualities: [],
  quality: '',
  qualityMode: 'remote',
  platform: '',
  line: 0,
  watchdog: null,
  // 用户手动调过声音后就不再被「重连即静音」覆盖（否则重连一次音量选择就丢了）
  soundUserSet: false,
  // 正在恢复观看偏好的过程中，别把「恢复动作」当成用户改动再写回偏好
  applyingPrefs: false,
  // 看门狗用来判断播放位置是否倒退
  lastTime: null,
  // 连续拿到短分片的次数
  shortStreams: 0,
  // 连续超阈值的次数，攒够几次才追帧
  lagHits: 0,
  // 近期「等数据」的时间戳，用于判断是否该自动降档
  starveMarks: [],
  degrading: false,
  // 拆流/重连期间忽略错误事件，否则会形成重连死循环
  clearing: false,
  // 播放阶段互斥。暂停是用户意图，跨断网和换线保留。
  phase: 'idle',
  get resolving() { return this.phase === 'preparing' || this.phase === 'resolving'; },
  get hostOffline() { return this.phase === 'waiting-live'; },
  get manualRetryRequired() { return this.phase === 'manual'; },
  get needsReconnect() { return ['retry', 'network', 'manual', 'interrupted', 'exhausted'].includes(this.phase); },
  networkOffline: false,
  networkRecoveryUntil: 0,
  awaitingHealthyPlay: false,
  autoplayBlocked: false,
  stallRetry: false,
  playedInRoom: false,
  stallState: null,
  playSeq: 0,
  reconnectAttempt: 0,
  retryTimer: null,
  deferredRetry: null,
  get firstFrameSession() { return playback.firstFrame; },
  // 用来区分「分片流结束」和「HLS 时长正常增长」
  lastDuration: -1,
  durationStableAt: 0,
};

const playback = createPlaybackSession(key =>
  state.currentRoom?.key === key && !player.userPaused && !player.needsReconnect);
const {
  clearPendingRoomSelect, markRoomSelect, consumeRoomSelect, monotonicNow,
  cancelFirstFrameProbe, clearFirstFrameSession, armFirstFrameProbe,
} = playback;

const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

const platform = (id) => PLATFORM[id] || { name: id || '未知平台', short: id || '直播', color: '#8b90a0' };
const fmtNum = (value) => {
  const number = Number(value) || 0;
  if (number >= 1e8) return `${(number / 1e8).toFixed(1)}亿`;
  if (number >= 1e4) return `${(number / 1e4).toFixed(1)}万`;
  return String(number);
};
/**
 * 直播间标题。
 * 虎牙这类平台在主播没设置标题时，返回的 roomName 是空串（页面上的 host-name 也是空的），
 * 并不是我们解析失败。这时退回主播名，别显示「虎牙 房间 123456」这种占位符。
 */
const roomName = (room) =>
  room.customTitle || room.title || room.anchor || `${platform(room.platform).short} 房间 ${room.roomId}`;
const creatorName = (room) => room.anchor || room.importedName || room.customTitle || `${platform(room.platform).short} ${room.roomId}`;
const missingProfile = (room) => room.platform === 'douyin' && !room.anchor;
// 目录刷新失败时保留旧资料，但不能把上一次开播当作本次确认。
const uncertainLive = room => ['restricted', 'unknown', 'no_stream'].includes(room?.status) ||
  (!room?.status && room?.platform === 'douyin' && room.live && !!room.lastError);
const creatorKey = (room) => room.anchor
  ? `name:${room.anchor.trim().toLocaleLowerCase()}`
  : `room:${room.platform}:${room.roomId}`;

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const error = new Error(data.error || `请求失败 (${response.status})`);
    error.status = response.status;
    // 带上错误码，前端要据此区分「发言受限」和其他失败
    if (data.code) error.code = data.code;
    if (networkKinds.has(data.failure)) error.failure = data.failure;
    if (data.roomStatus) error.roomStatus = data.roomStatus;
    if (data.retryable === false) error.retryable = false;
    throw error;
  }
  return data;
}

/* ---------------- 开播状态刷新 ---------------- */

const REFRESH_INTERVAL_MS = 180_000;

// 只有「会影响卡片显示」的字段变了才重渲染，避免每次轮询都闪一下
const cardSignature = room => JSON.stringify([
  room.key, room.live, room.importedName, room.title, room.anchor, room.avatar, room.cover, room.coverAlt, room.area,
  room.customTitle, room.pinned, room.status, !!room.lastError, room.pending || room.lastChecked === null,
]);

// 系统的 online 只说明网络接口可用。代理断流时它可能一直为 true，
// 因此只在有待核实房间时，用真实目录结果确认恢复，不常驻探测外部地址。
const networkKinds = new Set(['dns', 'timeout', 'connection', 'tls']);
const needsRecheck = room => room.status === 'unknown' && (!room.failure || networkKinds.has(room.failure));
let recoveryTimer = null;
let recoveryRound = 0;
let networkNotice = false;

function scheduleCatalogRecovery(immediate = false) {
  const pending = state.rooms.some(needsRecheck);
  if (!pending || isDocumentHidden() || isBrowserOffline() || immediate) {
    if (recoveryTimer !== null) clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  if (!pending) {
    recoveryRound = 0;
    networkNotice = false;
    return;
  }
  if (isDocumentHidden() || isBrowserOffline() || recoveryTimer !== null || state.refreshing) return;
  const delay = immediate ? 0 : [3500, 6500, 15000, 30000][recoveryRound] ?? 60000;
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    if (isDocumentHidden() || isBrowserOffline() || !state.rooms.some(needsRecheck)) return;
    recoveryRound++;
    refreshRooms({ recovery: true });
  }, delay);
}

function reconcileNetwork(previous) {
  const platforms = new Set(state.rooms.filter(r => networkKinds.has(r.failure)).map(r => r.platform));
  if (platforms.size >= 2 && !networkNotice && !state.currentRoom) {
    networkNotice = true;
    toast('网络连接异常，直播状态将在恢复后自动更新');
  }
  const confirmed = new Set(state.rooms.filter(r => r.status === 'live' || r.status === 'offline').map(r => r.key));
  const recovered = previous.filter(r => needsRecheck(r) && confirmed.has(r.key));
  if (!recovered.length) return;
  recoveryRound = 0;
  // 仅唤醒仍在等待网络的同一房间，不打断健康播放、手动暂停或平台验证。
  if (recovered.some(r => r.key === state.currentRoom?.key && networkKinds.has(r.failure)) &&
      ['retry', 'exhausted'].includes(player.phase) && !player.userPaused && !isBrowserOffline() && !isDocumentHidden()) {
    // 目录可达并不保证视频接口可达，提前唤醒同样计入重试预算。
    if (player.phase === 'exhausted' && player.recoveryWakeUsed) return;
    if (player.phase === 'exhausted') player.recoveryWakeUsed = true;
    player.reconnectAttempt++;
    reconnectLiveStream('网络已恢复，正在重新连接…', { fromRetry: true });
  }
}

// 唤醒和重新联网时，观看页也需要同步侧栏。隐藏时只记一次，恢复可见再检查。
let catalogWakePending = false;
function refreshDueRooms() {
  if (state.rooms.some(needsRecheck)) scheduleCatalogRecovery();
  if (isDocumentHidden() || isBrowserOffline() || (state.currentRoom && !catalogWakePending)) return;
  if (state.refreshing || state.manualRefresh) return;
  catalogWakePending = false;
  const now = Date.now();
  if (state.rooms.some(room => !room.lastChecked || now - room.lastChecked > 60_000)) {
    return refreshRooms({ silent: true });
  }
}

function updateText(node, text) {
  if (!node || node.textContent === String(text)) return;
  if (node.textContent) window.hubMotion?.feedback(node);
  node.textContent = text;
}

function relativeTime(timestamp) {
  if (!timestamp) return '尚未检查';
  const diff = Math.max(0, Date.now() - timestamp);
  if (diff < 60_000) return '刚刚更新';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前更新`;
  return `${Math.floor(diff / 3_600_000)} 小时前更新`;
}

function renderHeaderNote() {
  const note = $('#headerNoteText');
  if (!note) return;
  const latest = Math.max(0, ...state.rooms.map((room) => room.lastChecked || 0));
  const checkedAt = state.lastRefreshAt || latest;
  // 正在直播的数量已在副标题里，右侧只留更新时间，别把同一个数字说两遍
  note.textContent = state.rooms.length ? relativeTime(checkedAt) : '还没有导入房间';
  // 更新时间并入刷新按钮后，"过期"状态挂在按钮上（数字变琥珀色）
  $('#refreshRooms')?.classList.toggle(
    'is-stale',
    state.rooms.length > 0 && Date.now() - checkedAt > 15 * 60_000,
  );
}

function updateRefreshUi() {
  const button = $('#refreshRooms');
  if (!button) return;
  button.disabled = state.manualRefresh || state.rooms.length === 0;
  button.classList.toggle('is-busy', state.refreshSpinning);
  updateText($('#refreshLabel'), state.refreshSpinning ? '刷新中' : '刷新');
  renderHeaderNote();
}

async function fetchCatalogBatch(force, recovery, onRoom) {
  const response = await fetch('/api/rooms/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify({ force, recovery }),
    signal: typeof AbortSignal !== 'undefined' ? AbortSignal.timeout(60000) : undefined,
  });
  if (!response.ok) throw new Error('暂时无法刷新');
  if (!response.headers.get('content-type')?.includes('application/x-ndjson')) return response.json();
  let pending = '';
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + text).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.rooms) return event;
      if (event.room) onRoom(event.room);
    }
  }
  throw new Error('刷新未完成');
}

async function refreshRooms({ force = false, silent = true, recovery = false } = {}) {
  if (!state.rooms.length || state.manualRefresh) return;
  if (state.refreshing && !force) return;
  let spinTimer;
  if (!silent) {
    state.manualRefresh = state.refreshSpinning = true;
    spinTimer = setTimeout(() => {
      state.refreshSpinning = false;
      updateRefreshUi();
      toast('部分房间响应较慢，正在后台更新');
    }, 4000);
    updateRefreshUi();
  }
  const initial = new Map();
  const pending = new Map();
  let paintTimer;
  function merge(batch, final) {
    const previous = state.rooms;
    state.rooms = previous.map(room => {
      const before = initial.get(room.key);
      const next = batch.get(room.key);
      if (!next || !before || room.lastChecked !== before.lastChecked || room.addedAt !== before.addedAt) return room;
      const merged = { ...next, pinned: room.pinned, order: room.order, customTitle: room.customTitle };
      initial.set(room.key, { lastChecked: merged.lastChecked, addedAt: merged.addedAt });
      return merged;
    });
    if (final && force) render();
    else updateCatalog(previous);
    reconcileNetwork(previous);
  }
  try {
    if (state.refreshing) {
      await state.refreshing;
    }
    for (const room of state.rooms) initial.set(room.key, { lastChecked: room.lastChecked, addedAt: room.addedAt });
    const request = fetchCatalogBatch(force, recovery, room => {
      pending.set(room.key, room);
      if (paintTimer == null) paintTimer = setTimeout(() => {
        paintTimer = null;
        merge(pending, false);
        pending.clear();
      }, 120);
    });
    state.refreshing = request.catch(() => {});
    const result = await request;
    state.lastRefreshAt = Date.now();
    merge(new Map(result.rooms.map(room => [room.key, room])), true);
    if (!silent && !networkNotice) {
      toast(
        result.failed
          ? `已刷新 ${result.refreshed} 个房间，${result.failed} 个暂时取不到状态`
          : result.refreshed
            ? `已刷新 ${result.refreshed} 个房间`
            : '开播状态都是最新的',
      );
    }
  } catch (error) {
    if (!silent) toast('刷新未完成，请稍后重试');
  } finally {
    if (paintTimer != null) clearTimeout(paintTimer);
    if (spinTimer != null) clearTimeout(spinTimer);
    if (!silent) state.manualRefresh = state.refreshSpinning = false;
    state.refreshing = false;
    updateRefreshUi();
    scheduleCatalogRecovery();
    if (catalogWakePending) refreshDueRooms();
  }
}

function getCreators() {
  const groups = new Map();
  for (const room of state.rooms) {
    const key = creatorKey(room);
    if (!groups.has(key)) {
      groups.set(key, { key, name: creatorName(room), rooms: [], live: false, pinned: false, avatar: '', platform: room.platform, online: 0 });
    }
    const group = groups.get(key);
    group.rooms.push(room);
    // 头像：优先用「正在直播」房间的头像（一般同一个人，但避免离线占位图），否则用第一个
    if (room.avatar && (!group.avatar || room.live)) group.avatar = room.avatar;
    if (room.live) {
      group.live = true;
      group.online = Math.max(group.online, Number(room.online) || 0);
    }
    // 同一主播只要有一个房间被标为特别关注，整组就置顶
    if (room.pinned) group.pinned = true;
  }
  // 开播的冒泡到前列，组内再按名称排
  const list = [...groups.values()];
  list.sort((a, b) => Number(b.live) - Number(a.live) || a.name.localeCompare(b.name, 'zh-CN'));
  return list;
}

function renderSidebar() {
  const creators = getCreators();
  updateText($('#roomCount'), state.rooms.length);

  const pinned = creators.filter((creator) => creator.pinned);
  const rest = creators.filter((creator) => !creator.pinned);
  updateText($('#creatorCount'), `${rest.length} 位`);
  const liveCreators = rest.filter((creator) => creator.live);
  const offlineCreators = rest.filter((creator) => !creator.live);

  syncPinButton();
  const itemHTML = (creator, favorite = false) => {
    const p = platform(creator.platform);
    const img = creator.avatar
      ? `<img class="creator-avatar-img" src="${escapeHTML(creator.avatar)}" alt="" loading="lazy" decoding="async" onerror="this.classList.add('is-broken')">`
      : '';
    const primaryRoom = creator.live ? (creator.rooms.find((room) => room.live) || creator.rooms[0]) : creator.rooms[0];
    const title = missingProfile(primaryRoom) ? '资料待更新' : roomName(primaryRoom) || (creator.live ? '直播中' : '未开播');
    const dot = uncertainLive(primaryRoom)
      ? '<span class="nav-dot is-pending" title="开播状态待确认" aria-label="开播状态待确认"></span>'
      : `<span class="nav-dot ${creator.live ? 'is-on' : 'is-off'}" title="${creator.live ? '直播中' : '未开播'}" aria-label="${creator.live ? '直播中' : '未开播'}"></span>`;
    const watchingThis = state.currentRoom && creatorKey(state.currentRoom) === creator.key;
    return `<button class="creator-nav ${favorite ? 'is-pinned' : ''} ${watchingThis ? 'is-selected' : ''} ${creator.live ? 'is-live' : ''}" aria-label="${escapeHTML(creator.name)}" data-creator="${escapeHTML(creator.key)}" draggable="true">
      <span class="creator-avatar" style="--platform-color:${p.color}">
        ${img}
        <span class="creator-avatar-fallback" aria-hidden="true">${escapeHTML(creator.name.slice(0, 1))}</span>
      </span>
      <span class="nav-body">
        <span class="nav-name" title="${escapeHTML(creator.name)}">${escapeHTML(creator.name)}</span>
        <span class="nav-title${creator.live ? '' : ' is-off'}" title="${escapeHTML(title)}">${escapeHTML(title)}</span>
      </span>
      ${dot}<span class="now-playing" aria-hidden="true"><i></i><i></i><i></i></span>
    </button>`;
  };

  // ---- 特别关注：独立区块，不参与下面列表的滚动 ----
  const block = $('#favBlock');
  const head = $('#favToggle');
  const items = $('#favItems');
  const empty = $('#favEmpty');
  const collapsed = state.favCollapsed && pinned.length > 0;

  block.classList.toggle('is-empty', pinned.length === 0);
  block.classList.toggle('is-collapsed', collapsed);
  if (items) items.inert = collapsed;
  if (head) {
    head.hidden = pinned.length === 0;
    head.setAttribute('aria-expanded', String(!collapsed));
  }
  if (empty) empty.hidden = pinned.length > 0;
  const count = $('#favCount');
  updateText(count, `${pinned.length} 位`);
  if (items) items.innerHTML = pinned.map((creator) => itemHTML(creator, true)).join('');

  // ---- 我的主播：唯一的滚动容器 ----
  // 开播/未开播不再画横线：绿点/灰点已经表达了状态，多一条线只是噪音
  const parts = [];
  for (const creator of liveCreators) parts.push(itemHTML(creator));
  for (const creator of offlineCreators) parts.push(itemHTML(creator));
  const list = $('#streamerList');
  list.innerHTML = parts.join('');

  const sep = $('#favSep');
  if (sep) sep.hidden = collapsed || !(pinned.length && rest.length);

  bindCreatorEvents();
  syncFavOverflow();
}

/** 置顶区溢出时给底部渐隐（CSS 无法自己判断是否溢出） */
function syncFavOverflow() {
  requestAnimationFrame(() => {
    const items = $('#favItems');
    if (!items) return;
    items.classList.toggle('is-overflow', items.scrollHeight > items.clientHeight + 2);
  });
}

/** 侧栏条目事件（两处容器共用）：点击进房、右键移除、拖拽置顶 */
function bindCreatorEvents() {
  document.querySelectorAll('#favItems [data-creator], #streamerList [data-creator]').forEach((button) => {
    const key = button.dataset.creator;
    button.addEventListener('click', () => {
      const target = pickCreatorRoom(key);
      if (!target || state.currentRoom?.key === target.key) {
        clearPendingRoomSelect();
        return;
      }
      markRoomSelect(target.key, 'sidebar');
      location.hash = `#/room/${encodeURIComponent(target.key)}`;
    });
    // 折叠态：文字没了，靠气泡补名字和当前直播标题
    button.addEventListener('mouseenter', () => showRailTip(button));
    button.addEventListener('focus', () => showRailTip(button));
    button.addEventListener('mouseleave', hideRailTip);
    button.addEventListener('blur', hideRailTip);
    // 右键：复用卡片上的移除确认弹窗
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      removeCreator(key);
    });
    button.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData('text/plain', key);
      event.dataTransfer.effectAllowed = 'move';
      button.classList.add('is-dragging');
      hideRailTip();
    });
    button.addEventListener('dragend', () => button.classList.remove('is-dragging'));
  });
}

/**
 * 拖拽投放：拖进「特别关注」块 = 加入置顶，拖回下方列表 = 取消。
 * 只在启动时绑一次（容器是静态节点，内部内容每次渲染都会换）。
 */
function bindSidebarDnd() {
  const block = $('#favBlock');
  const list = $('#streamerList');
  if (!block || !list || block.dataset.bound === '1') return;
  block.dataset.bound = '1';

  const setOver = (on) => block.classList.toggle('is-over', on);

  block.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setOver(true);
  });
  block.addEventListener('dragleave', (event) => {
    if (!block.contains(event.relatedTarget)) setOver(false);
  });
  block.addEventListener('drop', (event) => {
    event.preventDefault();
    setOver(false);
    const key = event.dataTransfer?.getData('text/plain');
    if (key) setCreatorPinned(key, true);
  });

  // 列表任意位置都可放：拖回来 = 取消置顶
  list.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  list.addEventListener('drop', (event) => {
    event.preventDefault();
    const key = event.dataTransfer?.getData('text/plain');
    if (key) setCreatorPinned(key, false);
  });
}

/** 把某位主播的所有房间标为特别关注 / 取消 */
async function setCreatorPinned(key, pinned) {
  const rooms = state.rooms.filter((room) => creatorKey(room) === key);
  if (!rooms.length) return;
  if (rooms.every((room) => Boolean(room.pinned) === pinned)) return;
  const name = creatorName(rooms[0]);
  const finish = window.hubMotion?.capture([$('#streamerList')]);
  rooms.forEach((room) => { room.pinned = pinned; });
  renderSidebar();
  finish?.();
  const target = [...document.querySelectorAll('[data-creator]')].find(node => node.dataset.creator === key);
  window.hubMotion?.feedback(target);
  try {
    await Promise.all(rooms.map((room) =>
      api(`/api/rooms/${encodeURIComponent(room.key)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned }),
      })));
    toast(pinned ? `已把「${name}」加入特别关注` : `已取消「${name}」的特别关注`);
  } catch (error) {
    rooms.forEach((room) => { room.pinned = !pinned; });
    renderSidebar();
    toast(error.message);
  }
}

/** 侧栏右键删除：把这位主播的房间全部移除（复用卡片上的确认弹窗） */
async function removeCreator(key) {
  const rooms = state.rooms.filter((room) => creatorKey(room) === key);
  if (!rooms.length) return;
  const name = creatorName(rooms[0]);
  const more = rooms.length > 1 ? `（共 ${rooms.length} 个房间）` : '';
  if (!(await confirmDialog({
    title: '移除主播',
    text: `将从主播库移除「${name}」${more}，随时可以重新导入。`,
    confirmText: '移除',
  }))) return;
  try {
    await Promise.all(rooms.map((room) =>
      api(`/api/rooms/${encodeURIComponent(room.key)}`, { method: 'DELETE' })));
    const keys = new Set(rooms.map((room) => room.key));
    state.rooms = state.rooms.filter((room) => !keys.has(room.key));
    if (state.currentRoom && keys.has(state.currentRoom.key)) location.hash = '#/';
    render();
    toast(`已移除「${name}」`);
  } catch (error) {
    toast(error.message);
  }
}

/** 侧栏切台用：同一位主播优先给正在直播的房间 */
function pickCreatorRoom(key) {
  if (!key || key === 'all') return null;
  const rooms = state.rooms.filter((room) => creatorKey(room) === key);
  return rooms.find((room) => room.live) || rooms[0] || null;
}

/* ---------------- 外观（跟随系统 / 日间 / 夜间）---------------- */

const THEME_KEY = 'livehub:theme';
const RAIL_KEY = 'livehub:rail';
const FAV_KEY = 'livehub:favCollapsed';
const themeQuery = window.matchMedia('(prefers-color-scheme: dark)');
const THEME_NAME = { follow: '跟随系统', light: '日间', dark: '夜间' };
const THEME_ICON = {
  follow: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2" /><path d="M9 20h6M12 16.5V20" /></svg>',
  light: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2.8v2.1M12 19.1v2.1M2.8 12h2.1M19.1 12h2.1M5.6 5.6l1.5 1.5M16.9 16.9l1.5 1.5M18.4 5.6l-1.5 1.5M7.1 16.9l-1.5 1.5" /></svg>',
  dark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.8 6.8 0 0 0 10.5 10.5z" /></svg>',
};

function readStoredTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'follow') return saved;
  } catch { /* 隐私模式下 localStorage 可能不可用 */ }
  return 'follow';
}

/** 当前实际生效的主题（跟随系统时看系统偏好） */
function resolvedTheme() {
  if (state.theme === 'light' || state.theme === 'dark') return state.theme;
  return themeQuery.matches ? 'dark' : 'light';
}

function applyTheme() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  // 主进程同步窗口底色：拉伸窗口时露出的底色不能还是另一个主题的
  window.livehub?.setTheme?.(theme);

  const button = $('#themeBtn');
  if (button) {
    const icon = button.querySelector('.theme-ico');
    if (icon) icon.innerHTML = THEME_ICON[state.theme];
    const label = `外观：${THEME_NAME[state.theme]}`;
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  const value = $('#themeValue');
  if (value) value.textContent = THEME_NAME[state.theme];
  $('#themeMenu')?.querySelectorAll('[data-theme-mode]').forEach((item) => {
    const active = item.dataset.themeMode === state.theme;
    item.setAttribute('aria-checked', String(active));
    const key = item.querySelector('.k');
    if (key) key.textContent = '✓';
  });
}

function setTheme(next) {
  if (!Object.hasOwn(THEME_NAME, next) || next === state.theme) return;
  state.theme = next;
  try { localStorage.setItem(THEME_KEY, next); } catch { /* 忽略 */ }
  applyTheme();
  window.hubMotion?.feedback($('.theme-ico'));
}

function toggleThemeMenu(force) {
  const menu = $('#themeMenu');
  const button = $('#themeBtn');
  if (!menu || !button) return;
  const open = typeof force === 'boolean' ? force : menu.hidden;
  menu.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}

/* ---------------- 侧栏折叠 ---------------- */

const compactLayout = window.matchMedia('(max-width: 720px)');

function applyRail(animate = false) {
  const shell = $('.hub-shell');
  const button = $('#railToggle');
  if (!shell || !button) return;
  setDrawer(false);
  const rail = state.rail && !compactLayout.matches;
  const changed = shell.classList.contains('is-rail') !== rail;
  const label = rail || compactLayout.matches ? '展开侧栏' : '收起侧栏';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', String(!rail && !compactLayout.matches));
  button.title = label;
  if (!changed) return;
  hideRailTip();
  toggleThemeMenu(false);
  const finish = animate && window.hubMotion?.capture(state.currentRoom
    ? [$('#watchRoomHeading'), $('#watchPlayer')]
    : [$('.catalog-header'), $('.catalog-tools'), $('#roomGrid')]);
  shell.classList.toggle('is-rail', rail);
  // 自动模式可能跨过裁切阈值。动画测量前先确定最终比例，避免下一帧二次改尺寸。
  if (state.currentRoom && finish) syncPlayerAspect();
  if (finish) finish();
}

function hideRailTip() {
  const tip = $('#railTip');
  if (tip) tip.hidden = true;
}

/** 折叠态下文字全没了，气泡是唯一能看全「谁、在播什么」的地方 */
function showRailTip(button) {
  if (!state.rail || compactLayout.matches) return;
  const tip = $('#railTip');
  if (!tip) return;
  const name = button.querySelector('.nav-name')?.textContent || '';
  if (!name) return;
  const title = button.querySelector('.nav-title')?.textContent || '';
  tip.innerHTML = `<b>${escapeHTML(name)}</b>${title ? `<small>${escapeHTML(title)}</small>` : ''}`;
  tip.hidden = false;
  const roster = $('.roster');
  if (!roster) return;
  const base = roster.getBoundingClientRect();
  const rect = button.getBoundingClientRect();
  tip.style.left = `${roster.offsetWidth + 6}px`;
  tip.style.top = `${Math.max(8, rect.top - base.top + rect.height / 2 - tip.offsetHeight / 2)}px`;
}

function renderPlatformFilters() {
  const counts = new Map();
  for (const room of state.rooms) counts.set(room.platform, (counts.get(room.platform) || 0) + 1);
  if (state.platform !== 'all' && !counts.has(state.platform)) state.platform = 'all';
  const platformIds = Object.keys(PLATFORM).filter((id) => counts.has(id));
  $('#platformFilters').innerHTML = [
    `<button class="filter-chip ${state.platform === 'all' ? 'is-selected' : ''}" data-platform="all">全部平台</button>`,
    ...platformIds.map((id) => `<button class="filter-chip ${state.platform === id ? 'is-selected' : ''}" data-platform="${id}">
      <i style="--platform-color:${platform(id).color}"></i>${platform(id).short}
    </button>`),
  ].join('');
  const buttons = $('#platformFilters').querySelectorAll('[data-platform]');
  buttons.forEach((button) => {
    button.setAttribute?.('aria-pressed', String(button.dataset.platform === state.platform));
    button.addEventListener('click', () => {
      if (state.platform === button.dataset.platform) return;
      state.platform = button.dataset.platform;
      for (const item of buttons) {
        item.classList?.toggle('is-selected', item === button);
        item.setAttribute?.('aria-pressed', String(item === button));
      }
      renderRooms();
    });
  });
}

function getVisibleRooms() {
  const query = state.query.trim().toLocaleLowerCase();
  const rooms = state.rooms.filter((room) => {
    const matchesPlatform = state.platform === 'all' || room.platform === state.platform;
    if (!matchesPlatform) return false;
    return matchesRoom(room, query);
  });

  const order = (a, b) => (a.order ?? 0) - (b.order ?? 0);
  if (state.sort === 'online') rooms.sort((a, b) => (Number(b.online) || 0) - (Number(a.online) || 0) || order(a, b));
  else if (state.sort === 'added') rooms.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  else if (state.sort === 'name') rooms.sort((a, b) => creatorName(a).localeCompare(creatorName(b), 'zh-CN'));
  else rooms.sort((a, b) => Number(!!b.live) - Number(!!a.live) || (Number(b.online) || 0) - (Number(a.online) || 0) || order(a, b));
  return rooms;
}

// 仅在内存短暂记住加载成功的备用地址。主地址刷新后立即重新尝试。
const coverChoices = new Map();

function coverLoaded(img) {
  img.classList?.add('is-loaded');
  img.previousElementSibling.hidden = true;
  const { primary } = img.dataset;
  if (!primary) return;
  const src = img.getAttribute('src');
  const previous = coverChoices.get(primary);
  if (src === primary) {
    coverChoices.delete(primary);
  } else if (previous?.src !== src || previous.until <= Date.now()) {
    coverChoices.set(primary, { src, until: Date.now() + 300_000 });
    if (coverChoices.size > 64) coverChoices.delete(coverChoices.keys().next().value);
  }
}

function coverFailed(img) {
  const backup = img.dataset.backup;
  if (!backup) return img.remove();
  delete img.dataset.backup;
  img.src = backup;
}

function audienceBadge(room) {
  return room.live && room.online ? `<span class="cover-audience" title="房间人气">${fmtNum(room.online)}<em>人气</em></span>` : '';
}

function cardLink(room) {
  const url = `#/room/${encodeURIComponent(room.key)}`;
  const label = `在 LiveHub 内打开 ${creatorName(room)} 的${platform(room.platform).name}直播间`;
  return `<a class="room-card-link" href="${escapeHTML(url)}" data-room-key="${escapeHTML(room.key)}" aria-label="${escapeHTML(label)}"></a>`;
}

function renderCard(room, index = 0) {
  const p = platform(room.platform);
  const creator = creatorName(room);
  // 主播没设标题时，卡片这行改显示分区——上行已经是主播名，再重复一遍没意义
  const title = room.customTitle || (missingProfile(room) ? '资料待更新' : room.title || room.area || roomName(room));
  // 图片加载中、签名过期或解码失败时保留头像背景，不能让卡片变成空白。
  const fallback = room.platform === 'douyin' && room.avatar
    ? `<img src="${escapeHTML(room.avatar)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`
    : '';
  const choice = room.coverAlt && coverChoices.get(room.cover);
  const preferAlt = choice && choice.src === room.coverAlt && choice.until > Date.now();
  const src = preferAlt ? room.coverAlt : room.cover;
  const backup = preferAlt ? room.cover : room.coverAlt;
  const cover = `<div class="cover-placeholder" style="--platform-color:${p.color}" aria-hidden="true">
      <span>${escapeHTML(creator.slice(0, 1))}</span>${fallback}
    </div>` + (room.cover
    ? `<img class="room-cover-image" src="${escapeHTML(src)}" data-primary="${escapeHTML(room.coverAlt ? room.cover : '')}" data-backup="${escapeHTML(backup)}" ${index < 3 && !state.currentRoom ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'} decoding="async" alt="${escapeHTML(creator)} 的直播封面" onload="coverLoaded(this)" onerror="coverFailed(this)">`
    : '');
  const pending = uncertainLive(room) || (!room.live && (room.pending || room.lastChecked === null || (missingProfile(room) && room.lastError)));
  // 状态只在封面上留一个信号：直播中（红点）/ 待更新（黄点）。
  // 未开播不再放胶囊，封面压灰 + 居中「未开播」，整页少一排灰胶囊，干净很多。
  // 状态只用一个小圆点表达，不再每条都挂「直播中」胶囊——四张卡片重复同一个标签很吵
  const pendingLabel = room.status === 'restricted' ? '访问受限' : room.status === 'no_stream' ? '暂无可用线路' : '信息待更新';
  const stateChip = pending
    ? `<span class="live-state is-pending" title="${pendingLabel}" aria-label="${pendingLabel}"><i></i></span>`
    : room.live
      ? '<span class="live-state is-live" title="直播中" aria-label="直播中"><i></i></span>'
      : '';
  // 人气从标题行挪到封面左下角，标题行只留标题
  const audience = pending ? '' : audienceBadge(room);
  const cardState = pending ? ' is-pending' : room.live ? ' is-live' : '';
  return `<article class="room-card${cardState}">
    ${cardLink(room)}
    <div class="room-cover">
      ${cover}
      <span class="platform-chip" style="--platform-color:${p.color}"><i></i>${escapeHTML(p.short)}</span>
      ${stateChip}
      ${audience}
      <span class="cover-play" aria-hidden="true">▶</span>
      <span class="cover-offline" aria-hidden="true"><i>未开播</i></span>
    </div>
    <div class="room-card-body">
      <div class="room-card-head">
        <span class="room-avatar" style="--platform-color:${p.color}">${room.avatar ? `<img class="room-avatar-img" src="${escapeHTML(room.avatar)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : ''}<span class="room-avatar-fallback" aria-hidden="true">${escapeHTML(creator.slice(0, 1))}</span></span>
        <span class="room-creator" title="${escapeHTML(creator)}">${escapeHTML(creator)}</span>
        <button class="remove-room" type="button" data-remove="${escapeHTML(room.key)}" aria-label="从主播库移除 ${escapeHTML(creator)}" title="移除房间">···</button>
      </div>
      <div class="room-card-title" title="${escapeHTML(title)}">${escapeHTML(title)}</div>
    </div>
  </article>`;
}

// 服务端按 lastChecked 跳过新鲜房间。前端按 key 对齐，排序变化时移动原卡片。
function updateCatalog(previous) {
  const old = new Map(previous.map(room => [room.key, room]));
  const changed = new Set();
  let reordered = previous.length !== state.rooms.length;
  let audienceChanged = false;
  state.rooms.forEach((room, i) => {
    const before = old.get(room.key);
    if (!before || cardSignature(before) !== cardSignature(room)) changed.add(room.key);
    if (before?.online !== room.online) audienceChanged = true;
    if (previous[i]?.key !== room.key || before?.order !== room.order) reordered = true;
  });
  if (!changed.size && !reordered && !audienceChanged) return;
  if (changed.size || reordered) renderSidebar();
  if (state.currentRoom) return;
  if (reordered) renderPlatformFilters();
  renderRooms({ old, changed });
}

function patchCards(grid, rooms, { old, changed }) {
  const visible = new Set(rooms.map(room => room.key));
  const nodes = new Map();
  for (const card of [...grid.children]) {
    const key = card.querySelector('[data-room-key]').dataset.roomKey;
    if (!visible.has(key) || changed.has(key)) {
      cardObserver?.unobserve(card);
      card.remove();
    }
    else nodes.set(key, card);
  }
  rooms.forEach((room, index) => {
    let card = nodes.get(room.key);
    if (!card) {
      const template = document.createElement('template');
      template.innerHTML = renderCard(room, index);
      card = template.content.firstElementChild;
    } else {
      if (room.live && !uncertainLive(room) && !card.classList?.contains('is-deferred') && old.get(room.key)?.online !== room.online) {
        const badge = card.querySelector('.cover-audience');
        if (!room.online) badge?.remove();
        else if (badge) {
          badge.firstChild.textContent = fmtNum(room.online);
          window.hubMotion?.feedback(badge);
        }
        else card.querySelector('.cover-play').insertAdjacentHTML('beforebegin', audienceBadge(room));
      }
    }
    const at = grid.children[index];
    if (at !== card) grid.insertBefore(card, at || null);
  });
}

// 长目录保留每间房的等高位置和键盘入口，只在靠近视口时构建图片和控件。
const eagerCatalogLimit = 48;
let cardObserver;
function fillCard(card) {
  if (!card?.classList.contains('is-deferred') || !card.isConnected) return;
  const room = state.rooms.find(item => item.key === card.firstElementChild.dataset.roomKey);
  if (!room) return;
  cardObserver?.unobserve(card);
  const template = document.createElement('template');
  template.innerHTML = renderCard(room, 3);
  const content = template.content.firstElementChild;
  card.className = content.className;
  content.firstElementChild.remove();
  card.append(...content.children);
}

function drawCards(grid, rooms) {
  cardObserver?.disconnect();
  if (rooms.length <= eagerCatalogLimit || typeof IntersectionObserver === 'undefined') {
    grid.innerHTML = rooms.map(renderCard).join('');
    return;
  }
  cardObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) fillCard(entry.target);
  }, { rootMargin: '420px 0px' });
  grid.innerHTML = rooms.map((room, i) => i < 18 ? renderCard(room, i)
    : `<article class="room-card is-deferred">${cardLink(room)}</article>`).join('');
  for (const card of grid.querySelectorAll('.is-deferred')) cardObserver.observe(card);
}

function renderRooms(delta) {
  const rooms = getVisibleRooms();
  $('#catalogTitle').textContent = '主播目录';
  const liveCount = rooms.filter((room) => room.live && !uncertainLive(room)).length;
  const uncertain = rooms.filter(uncertainLive).length;
  updateText($('#catalogSubtitle'), `${rooms.length} 个房间 · ${liveCount} 个正在直播${uncertain ? ` · ${uncertain} 个待确认` : ''}`);
  const grid = $('#roomGrid');
  // 长目录不在重建网格后强制同步布局，保留筛选按钮与结果数字的反馈。
  const settle = !delta && state.rooms.length <= eagerCatalogLimit && window.hubMotion?.cards(grid);
  if (delta) patchCards(grid, rooms, delta);
  else drawCards(grid, rooms);
  if (settle) settle();
  $('.catalog-tools').hidden = !state.rooms.length;
  $('#catalogEmpty').hidden = rooms.length > 0;
  if (!rooms.length) {
    const libraryEmpty = state.rooms.length === 0;
    const [title, copy, action] = state.libraryError
      ? ['无法读取本地主播库', '暂时无法显示已保存的房间，请重试。', '重新读取']
      : libraryEmpty
        ? ['添加第一个直播间', '粘贴直播间链接，或输入平台和房间号。', '添加直播间']
        : ['没有匹配的房间', '试试其他关键词，或返回全部平台。', '清除筛选'];
    $('#emptyTitle').textContent = title;
    $('#emptyCopy').textContent = copy;
    $('#emptyAction').textContent = action;
    if (state.libraryError) $('#catalogSubtitle').textContent = '读取失败';
  }
}

function handleRoomGridClick(event) {
  if (event.target.closest('[data-remove]')) {
    clearPendingRoomSelect();
    return removeCard(event);
  }
  const link = event.target.closest('.room-card-link');
  if (!link) return;
  if (event.defaultPrevented || (event.button != null && event.button !== 0) ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    clearPendingRoomSelect();
    return;
  }
  const key = link.dataset?.roomKey || decodeRouteKey(link.getAttribute('href'));
  const room = key && state.rooms.find((item) => item.key === key);
  if (!room || (state.currentRoom?.key === room.key && !$('#watchPage').hidden)) {
    clearPendingRoomSelect();
    return;
  }
  markRoomSelect(room.key, 'card');
}

async function removeCard(event) {
  const button = event.target.closest('[data-remove]');
  if (!button) return;
  const room = state.rooms.find((item) => item.key === button.dataset.remove);
  if (!room) return;
  if (!(await confirmDialog({
    title: '移除主播',
    text: `将从主播库移除「${creatorName(room)}」的房间，随时可以重新导入。`,
    confirmText: '移除',
  }))) return;
  try {
    await api(`/api/rooms/${encodeURIComponent(room.key)}`, { method: 'DELETE' });
    state.rooms = state.rooms.filter((item) => item.key !== room.key);
    render();
    toast('已从主播库移除');
  } catch (error) {
    toast(error.message);
  }
}

function render() {
  renderSidebar();
  if (state.currentRoom) return;
  renderPlatformFilters();
  renderRooms();
  updateRefreshUi();
}

function showPlayerMessage(message, kind = '') {
  const panel = $('#playerMessage');
  panel.classList.remove('is-hidden', 'is-error');
  if (kind === 'error') panel.classList.add('is-error');
  updateText($('#playerMessageText'), message);
  updateText($('#playerStatus'), kind === 'error' ? '播放异常' : message);
}

/* 未开播时自动重试：每 30 秒重新解析一次，不用用户手动点「重新连接」 */
const OFFLINE_RETRY_SECONDS = 30;
let offlineTimer = null;

function clearOfflineTimer() {
  if (offlineTimer) clearInterval(offlineTimer);
  offlineTimer = null;
}

function scheduleOfflineRetry(room) {
  clearOfflineTimer();
  let left = OFFLINE_RETRY_SECONDS;
  const paint = () => {
    if (state.currentRoom?.key !== room.key) return clearOfflineTimer();
    updateText($('#playerMessageText'), `主播当前未开播 · ${left} 秒后自动重试`);
  };
  paint();
  const timer = offlineTimer = setInterval(() => {
    if (offlineTimer !== timer) return;
    if (state.currentRoom?.key !== room.key) return clearOfflineTimer();
    if (player.userPaused || isBrowserOffline()) return;
    left -= 1;
    if (left > 0) {
      if (!isDocumentHidden()) paint();
      return;
    }
    clearOfflineTimer();
    loadWatchRoom(room, { fromOfflineRetry: true, fresh: true });
  }, 1000);
}

function clearPlayerEngine(leaving = false) {
  player.starveMarks = [];
  player.lowBufferSince = 0;
  const video = $('#watchVideo');
  // 拆流时 removeAttribute('src') + load() 必然触发一次 error 事件，
  // 这不是播放故障。不挡住它，error 回调会立刻触发重连，
  // 重连又拆流又触发 error —— 每 2.5 秒转一圈，直播根本没法看。
  player.engineEvents?.abort();
  player.engineEvents = null;
  clearTimeout(player.clearTimer);
  player.clearTimer = null;
  clearRetryTimer();
  clearTimeout(idleTimer);
  player.clearing = !leaving;
  if (!leaving) player.clearTimer = setTimeout(() => { player.clearing = false; }, 400);
  stopPlayWatchdog();
  cancelFirstFrameProbe();
  player.stallState = null;
  player.autoplayBlocked = false;
  player.playSeq++;
  // 引擎可能仅完成部分初始化。每一步都独立尝试，避免异常中断后续解绑。
  const { hls, flv } = player;
  player.hls = player.flv = null;
  try { hls?.destroy(); } catch { console.warn('[player] HLS 销毁失败'); }
  if (flv) {
    for (const method of ['pause', 'unload', 'detachMediaElement', 'destroy']) {
      try { flv[method](); } catch { console.warn('[player] FLV 清理失败', method); }
    }
  }
  video.pause();
  video.removeAttribute('src');
  try { video.load(); } catch {}
}

function clearRetryTimer() {
  clearTimeout(player.retryTimer);
  player.retryTimer = null;
  player.deferredRetry = null;
}

function cancelWatchRequests() {
  playback.leave();
  player.networkRecoveryUntil = 0;
  clearRetryTimer();
  clearTimeout(player.degradeTimer);
  player.degradeTimer = null;
  player.degrading = false;
  player.degradeTask = null;
  player.phase = 'idle';
  player.recoveryWakeUsed = false;
  player.awaitingHealthyPlay = false;
  player.autoplayBlocked = false;
  player.stallRetry = false;
  player.playedInRoom = false;
  player.playSeq++;
  player.reconnectAttempt = 0;
  player.lowBufferSince = 0;
  player.healthySince = 0;
  lastReconnectAt = 0;
  lastOnlineReconnectAt = 0;
}

function releaseWatchResources() {
  clearOfflineTimer();
  stopDanmaku();
  stopBufferController();
  stopStallProbe();
  clearPlayerEngine(true);
}

function stopWatchRoom() {
  cancelWatchRequests();
  releaseWatchResources();
  clearPendingRoomSelect();
  player.streams = [];
  player.qualities = [];
  player.quality = '';
  player.qualityMode = 'remote';
  state.currentRoom = null;
  clearDanmakuOverlay();
  $('#searchInput').value = state.query;
  $('#catalog').hidden = false;
  $('#watchPage').hidden = true;
  render();
}

/** 标题行右侧的标签：平台 / 房间号 / 分区 / 人气 */
function setWatchTags(room) {
  const heading = $('#watchRoomHeading');
  if (heading) heading.style.setProperty('--platform-color', platform(room.platform).color);

  const platformTag = $('#watchPlatformTag');
  if (platformTag) platformTag.textContent = platform(room.platform).name;

  // 房间号不进视觉层（挪到 title 里，悬停可见）；分区并入副标题，标签只留平台 + 人气
  if (heading) heading.title = `房间号 ${room.roomId}`;

  const onlineTag = $('#watchOnlineTag');
  if (onlineTag) {
    const online = Number(room.online) || 0;
    onlineTag.textContent = online ? `${fmtNum(online)} 人气` : '';
    onlineTag.hidden = !online;
  }
}

/** 观看页头像：用真实头像，缺失或裂图时退回首字母占位 */
function setWatchAvatar(room) {
  const box = $('#watchAvatar');
  box.style.setProperty('--platform-color', platform(room.platform).color);
  $('#watchAvatarFallback').textContent = creatorName(room).slice(0, 1);
  setWatchTags(room);

  let img = box.querySelector('.watch-avatar-img');
  if (!room.avatar) {
    img?.remove();
    return;
  }
  if (!img) {
    img = document.createElement('img');
    img.className = 'watch-avatar-img';
    img.alt = '';
    img.decoding = 'async';
    // 加载失败就撤掉 img，露出底下的首字母
    img.addEventListener('error', () => img.remove());
    box.appendChild(img);
  }
  // img.src 读回来是绝对地址，没法直接跟 room.avatar 比，自己记一份避免重复加载
  if (img.dataset.src !== room.avatar) {
    img.dataset.src = room.avatar;
    img.src = room.avatar;
  }
}

async function enterWatchRoom(room, routeMeta = null) {
  if (!room) {
    clearPendingRoomSelect();
    return;
  }
  if (state.currentRoom?.key === room.key && !$('#watchPage').hidden) {
    clearPendingRoomSelect();
    return;
  }
  const startMeta = routeMeta || { origin: 'route', startAt: monotonicNow() };
  clearPendingRoomSelect();
  cancelWatchRequests();
  const entryId = player.requestId;
  releaseWatchResources();
  playback.enter(room, startMeta);
  state.currentRoom = room;
  $('#searchInput').value = '';
  syncPinButton();
  setFitMode('contain');
  // 切台只改高亮，保留现有头像、滚动位置和事件绑定。
  const activeCreator = creatorKey(room);
  document.querySelectorAll('#favItems [data-creator], #streamerList [data-creator]').forEach(button => {
    button.classList.toggle('is-selected', button.dataset.creator === activeCreator);
  });
  $('#catalog').hidden = true;
  $('#watchPage').hidden = false;
  updateText($('#watchLiveState'), room.live ? '正在直播' : '准备进入');
  updateText($('#watchTitle'), roomName(room));
  updateText($('#watchAnchor'), [creatorName(room), room.area].filter(Boolean).join(' · '));
  setWatchAvatar(room);
  clearDanmakuOverlay();
  $('#danmakuOverlay').classList.remove('is-visible');
  $('#toggleOverlay').disabled = true;
  setDanmakuOverlay(false);
  $('#roster').classList.remove('playing');
  $('#watchLayout').hidden = false;
  danmaku.canSend = false;
  danmaku.lastStatus = null;
  $('#danmakuInput').value = '';
  $('#danmakuInput').disabled = true;
  $('#danmakuInput').placeholder = '正在检查弹幕发送能力…';
  $('#danmakuForm button').disabled = true;
  $('#danmakuForm button').textContent = '发送';
  // 换房间先把上一次算出的尺寸清掉，免得留在这儿
  resetPlayerSize();

  $('#qualityBtn').textContent = '自动';
  $('#qualityBtn').title = '清晰度';
  $('#qualityBtn').ariaLabel = '清晰度 · 自动';
  $('#qualityBtn').disabled = true;
  $('#qualityOptions').innerHTML = '';
  $('#lineOptions').innerHTML = '';
  $('#lineTitle').hidden = true;
  closePlayerPopovers();
  showQualityHint('');
  player.qualities = [];
  player.quality = '';
  player.qualityMode = 'remote';
  player.streams = [];
  player.platform = room.platform;
  // 恢复这个直播间上次的声音、线路、弹幕设置（清晰度要等服务端返回档位后再套用）。
  // 偏好存在服务端，第一次要先把它们拉回来，不然后面 apply 到的是空数据。
  player.shortStreams = 0;
  player.starveMarks = [];
  player.degrading = false;
  player.diagLastAt = {};
  player.diagCount = 0;
  player.diagBufferLow = 99;
  player.lastDuration = -1;
  player.durationStableAt = 0;
  // 等待偏好期间，旧流的错误和网络恢复事件不能抢先开始新一轮取流。
  player.phase = 'preparing';
  await loadRoomPrefs();
  if (entryId !== player.requestId) return;
  applyRoomPrefs(room);
  $('#playerMessage').classList.remove('is-hidden', 'is-error');
  updateText($('#playerMessageText'), '正在连接直播间…');
  updateText($('#playerStatus'), '连接中');
  $('#watchPage').scrollTop = 0;
  // 抖音桌面端按房间协议偏好预读。本地引擎与取流并行，不提前连接媒体。
  // 预读失败会清除缓存，由 playStream 按实际协议重新加载并处理错误。
  if (window.livehub && room.platform === 'douyin' && !isBrowserOffline()) {
    void loadEngine(douyinProtocol() === 'hls' ? 'hls' : 'flv').catch(() => {});
  }
  startDanmaku(room);
  startBufferController();
  startStallProbe();
  loadWatchRoom(room, { fromEntry: true });
}

function decodeRouteKey(hash) {
  const match = String(hash || '').match(/^#\/room\/(.+)$/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

async function handleRoute() {
  const key = decodeRouteKey(location.hash);
  if (!key) {
    clearPendingRoomSelect();
    if (state.currentRoom) {
      stopWatchRoom();
      refreshDueRooms();
    }
    return;
  }
  const startMeta = consumeRoomSelect(key);
  const room = state.rooms.find((item) => item.key === key);
  if (room) await enterWatchRoom(room, startMeta);
  else {
    location.hash = '#/';
    toast('房间不存在，请从主播目录重新选择');
  }
}

/* ---------------- 弹幕 ---------------- */

const danmaku = {
  source: null,
  roomKey: null,
  shadowRoom: '',
  canSend: false,
  // 'server' = 服务端直发，'desktop' = 桌面端在页面里代发
  sendMode: false,
  // 本房间的发言门槛（粉丝牌/等级/禁言…）。命中后本房间不再尝试发送，直接把原因挂在输入框上
  restricted: null,
  sending: false,
  lastSentAt: 0,
  cooldownTimer: null,
  lastStatus: null,
  // 自己发出去的弹幕：平台回推时用来和乐观回显的那条去重
  selfSent: [],
};

/** 发送节流。平台限频之外多留一点余量，避免用户连点把账号送进冷却 */
const SEND_COOLDOWN_MS = 3000;

// 沿用原有上屏容量，满屏后不缓存待播消息。
const MAX_OVERLAY_NODES = 41;
const danmakuFlights = createDanmakuFlights();
let overlayHideTimer = null;

function clearDanmakuOverlay() {
  clearTimeout(overlayHideTimer);
  overlayHideTimer = null;
  danmakuFlights.reset();
  $('#danmakuOverlay')?.replaceChildren();
}

// 切换 macOS 全屏 Space 会短暂触发 visibilitychange。仅延后销毁在途文字，
// 后台停止接收上屏消息和暂停诊断的时机不变。桌面端也会把遮挡报告为最小化，统一等待 1.5 秒；切台和关闭立即清理。
function syncOverlayVisibility() {
  clearTimeout(overlayHideTimer);
  overlayHideTimer = null;
  if (!isDocumentHidden() || !$('#danmakuOverlay')?.childElementCount) return;
  overlayHideTimer = setTimeout(() => {
    overlayHideTimer = null;
    if (isDocumentHidden()) clearDanmakuOverlay();
  }, 1500);
}

const SELF_ECHO_MS = 10_000;

function startDanmaku(room) {
  danmaku.roomKey = room.key;

  // 抖音弹幕服务端连不上（要 a_bogus 签名），桌面端开一个隐藏窗口让页面自己算，
  // 主进程把 im/fetch 的响应体回灌给本地服务解码。
  if (room.platform === 'douyin' && window.livehub?.danmaku) {
    danmaku.shadowRoom = String(room.roomId);
    window.livehub.danmaku.open(danmaku.shadowRoom).catch(() => {});
  }

  const source = new EventSource(
    `/api/danmaku/stream?platform=${encodeURIComponent(room.platform)}&room=${encodeURIComponent(room.roomId)}`,
  );
  danmaku.source = source;

  source.addEventListener('status', (event) => {
    if (danmaku.source !== source) return;
    applyDanmakuStatus(room, JSON.parse(event.data));
  });

  const overlay = $('#danmakuOverlay');
  source.addEventListener('message', (event) => {
    if (danmaku.source !== source || !player.overlay || isDocumentHidden()) return;
    // 满屏时仍需消费刚发送的回声，避免恢复空位后误吞同名消息。
    if (overlay.childElementCount >= MAX_OVERLAY_NODES || danmakuFlights.busy()) {
      const last = danmaku.selfSent.at(-1);
      if (!last || Date.now() - last.at >= SELF_ECHO_MS) return;
    }
    pushDanmaku(JSON.parse(event.data));
  });
}

function stopDanmaku() {
  if (danmaku.source) danmaku.source.close();
  danmaku.source = null;
  danmaku.roomKey = null;
  if (danmaku.shadowRoom && window.livehub?.danmaku) {
    window.livehub.danmaku.close(danmaku.shadowRoom).catch(() => {});
  }
  danmaku.shadowRoom = '';
  danmaku.canSend = false;
  danmaku.lastStatus = null;
  danmaku.selfSent = [];
  danmaku.restricted = null;
  clearTimeout(danmaku.cooldownTimer);
  clearDanmakuOverlay();
  danmaku.sending = false;
}

function applyDanmakuStatus(room, status) {
  // 记住最近一次状态，账号变化时可以只重算发送能力，不用等下一次回推
  const previous = danmaku.lastStatus?.state;
  danmaku.lastStatus = status;
  // 仅真实重连成功时提前执行当前房间的一次待重试任务，沿用原有暂停和次数检查。
  if (status.state === 'connected' && ['connecting', 'reconnecting'].includes(previous) &&
      state.currentRoom?.key === room.key && player.phase === 'retry' && player.retryTimer &&
      Date.now() < player.networkRecoveryUntil && !player.userPaused && !isDocumentHidden() && !isBrowserOffline()) {
    player.networkRecoveryUntil = 0;
    player.reconnectAttempt++;
    reconnectLiveStream('弹幕已连接，正在恢复播放…', { fromRetry: true });
  }
  // 状态可能反复推送，恢复偏好不能把用户手动关闭的弹幕重新打开。
  $('#toggleOverlay').disabled = !status.read;
  setDanmakuOverlay(Boolean(status.read) && (readRoomPrefs(room.key)?.overlay ?? true));
  applySendCapability(room, status);
}

/* ---------------- 弹幕发送 ---------------- */

/**
 * 输入框的可用性由「平台支不支持发送」×「有没有登录账号」共同决定，
 * 每次弹幕状态回推时重新判断，中途登录也能立刻解锁。
 *
 * 两家能力来源不同：
 *   server  —— 服务端自己发（B 站），要求服务端有登录态
 *   desktop —— 桌面端在真实页面里代发（斗鱼/虎牙/抖音），登录态在页面分区里，服务端看不到
 */
function applySendCapability(room, status) {
  const name = platform(room.platform).name;
  const input = $('#danmakuInput');
  // 提示语那句已经去掉了；用哑对象吸收赋值，免得到处判空
  const note = $('#danmakuAuthNote') || { textContent: '' };
  const isDesktop = Boolean(window.livehub?.isDesktop);
  const desktopMode = status.sendMode === 'desktop';

  danmaku.sendMode = status.sendMode || false;
  danmaku.canSend = desktopMode
    ? Boolean(status.send) && isDesktop
    : Boolean(status.send) && Boolean(status.loggedIn);

  if (status.maxLength) input.maxLength = status.maxLength;

  if (!status.send) {
    input.disabled = true;
    input.placeholder = `${name}暂不支持发送弹幕`;
    note.textContent = `由 LiveHub 直连${name}弹幕通道，只读取聊天弹幕；${name}的发送通道暂未接入。`;
    syncSendButton();
    return;
  }

  // 本房间有发言门槛（粉丝牌/等级/禁言/需关注…）：把原因写在输入框上，
  // 但不锁死——用户去加粉丝团/解禁后，直接再点发送就能重试成功
  if (danmaku.restricted && danmaku.restricted.key === `${room.platform}:${room.roomId}`) {
    input.disabled = false;
    input.placeholder = '本直播间可能无法发言';
    note.textContent = `${danmaku.restricted.message}（满足条件后可直接再点发送重试）`;
    syncSendButton();
    return;
  }

  if (desktopMode && !isDesktop) {
    input.disabled = true;
    input.placeholder = `${name}弹幕需要在桌面端发送`;
    note.textContent = `${name}的发送要在真实页面里完成（签名和登录态都在页面内），请使用 LiveHub 桌面版。`;
    syncSendButton();
    return;
  }

  if (desktopMode) {
    const account = state.accounts.find((item) => item.platform === room.platform);
    input.disabled = false;
    input.placeholder = '发个弹幕…（Enter 发送）';
    note.textContent = account?.nickname
      ? `弹幕将由桌面端以${name}账号「${account.nickname}」在页面里发出，请遵守直播间规则。`
      : `弹幕将由桌面端用你在${name}的登录态发出；没登录会提示先登录。`;
    syncSendButton();
    return;
  }

  if (!status.loggedIn) {
    input.disabled = true;
    input.placeholder = `登录${name}账号后可发送弹幕`;
    note.textContent = `已接入${name}的发送通道，但还没有登录账号。在「平台账号」里登录后即可用你自己的身份发弹幕。`;
    syncSendButton();
    return;
  }

  const account = state.accounts.find((item) => item.platform === room.platform);
  input.disabled = false;
  input.placeholder = '发个弹幕…（Enter 发送）';
  note.textContent = account?.nickname
    ? `弹幕将以${name}账号「${account.nickname}」的身份发出，请遵守直播间规则。`
    : `弹幕将以已登录的${name}账号身份发出，请遵守直播间规则。`;
  syncSendButton();
}

/** 按钮状态是「能发 + 有内容 + 不在冷却」的三者交集 */
function syncSendButton() {
  const button = $('#danmakuForm button');
  const input = $('#danmakuInput');
  clearTimeout(danmaku.cooldownTimer);
  danmaku.cooldownTimer = null;

  const left = Math.ceil((SEND_COOLDOWN_MS - (Date.now() - danmaku.lastSentAt)) / 1000);
  const cooling = left > 0 && !danmaku.sending;
  button.classList.toggle('is-sending', danmaku.sending);
  updateText(button, danmaku.sending ? '发送中' : cooling ? `${left}s` : '发送');
  button.disabled = input.disabled || danmaku.sending || !input.value.trim() || cooling;
  if (cooling) {
    danmaku.cooldownTimer = setTimeout(syncSendButton, 250);
  }
}

async function submitDanmaku() {
  const room = state.currentRoom;
  const input = $('#danmakuInput');
  const content = input.value.trim();
  if (!room || !content || !danmaku.canSend || danmaku.sending) return;

  const source = danmaku.source;
  danmaku.sending = true;
  // 立刻清空输入框：发送要等服务端/桌面端校验几秒才有结果，
  // 等结果回来再清，用户会盯着自己那句话待好几秒，像没反应。
  input.value = '';
  syncSendButton();

  // 先占位再发：斗鱼这类平台的回推 1 秒就到，而发送要等服务端校验几秒才返回。
  // 如果等发送成功才插自己的那条，回推会先被当成别人的弹幕显示，最后变成两条。
  const record = { content, at: Date.now() };
  danmaku.selfSent = danmaku.selfSent.filter(item => record.at - item.at < SELF_ECHO_MS);
  danmaku.selfSent.push(record);
  const optimistic = pushDanmaku(
    { user: senderName(room.platform), content, color: '', timestamp: Date.now() },
    { self: true },
  );

  try {
    if (danmaku.sendMode === 'desktop') {
      // 桌面端在真实页面里代发：签名与登录态都在页面内，服务端不参与
      const result = await window.livehub.danmaku.send({
        platform: room.platform,
        roomId: String(room.roomId),
        content,
      });
      if (!result?.ok) {
        const error = new Error(result?.error || '发送失败');
        error.code = result?.code || 'failed';
        error.reason = result?.reason;
        throw error;
      }
    } else {
      await api('/api/danmaku/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: room.platform, room: String(room.roomId), content }),
      });
    }
    if (danmaku.source !== source) return;
    danmaku.lastSentAt = Date.now();
    // 之前判定过「本房间发不了」，现在发成功了（可能刚加了粉丝团），清掉提示
    if (danmaku.restricted) {
      danmaku.restricted = null;
      applySendCapability(room, danmaku.lastStatus || {});
    }
  } catch (error) {
    // 发送失败：把占位那条和去重记录一起撤掉，别留下幽灵弹幕；
    // 输入框里没有新内容时把刚才那句话还回去，方便直接重试
    if (danmaku.source !== source) return;
    if (optimistic) danmakuFlights.remove(optimistic);
    danmaku.selfSent = danmaku.selfSent.filter((item) => item !== record);
    // 发言门槛（粉丝牌/等级/禁言…）：记住它，之后的输入框直接显示原因，不再让你白试。
    // 服务端直发（B 站）不带 restricted 码，按文案兜一层
    const blocked =
      error.code === 'restricted' || /粉丝|等级|禁言|关注主播|发言权限|无权发言/.test(error.message || '');
    if (blocked) {
      danmaku.restricted = {
        key: `${room.platform}:${room.roomId}`,
        message: error.message,
        reason: error.reason || '',
      };
      applySendCapability(room, danmaku.lastStatus || {});
      toast(error.message);
      return;
    }
    if (!input.value.trim()) input.value = content;
    toast(error.message);
  } finally {
    if (danmaku.source === source) {
      danmaku.sending = false;
      syncSendButton();
    }
  }
}

/** 列表里「我」这一栏显示成什么名字 */
function senderName(platformId) {
  const account = state.accounts.find((item) => item.platform === platformId);
  return account?.nickname || '我';
}

/**
 * 平台会把自己发的弹幕回推一遍，和刚才乐观回显的那条内容相同 —— 丢掉回推。
 * 找不到对应记录说明乐观回显那条已经被挤掉了，照常显示，不吞消息。
 */
function consumeSelfEcho(msg) {
  const now = Date.now();
  const index = danmaku.selfSent.findIndex(
    (item) => item.content === msg.content && now - item.at < SELF_ECHO_MS,
  );
  if (index < 0) return false;
  danmaku.selfSent.splice(index, 1);
  return true;
}

function pushDanmaku(msg, { self = false } = {}) {
  // 平台回推的「自己那条」要吃掉：B 站会带 self 标记，斗鱼/虎牙/抖音不带，
  // 只能靠「刚才发过同内容」来判断，否则自己发的会显示成两条。
  if (!self && consumeSelfEcho(msg)) return;

  return player.overlay && !isDocumentHidden() ? spawnOverlay(msg) : null;
}

/** 判断弹幕颜色是否偏暗（用于选描边方向）：支持 #rgb / #rrggbb / rgb() */
function isDarkColor(color) {
  const text = String(color).trim();
  let r = 255, g = 255, b = 255;
  if (text.startsWith('#')) {
    const hex = text.slice(1);
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    r = parseInt(full.slice(0, 2), 16);
    g = parseInt(full.slice(2, 4), 16);
    b = parseInt(full.slice(4, 6), 16);
  } else {
    const nums = text.match(/\d+(\.\d+)?/g);
    if (nums && nums.length >= 3) [r, g, b] = nums.map(Number);
  }
  if ([r, g, b].some((v) => Number.isNaN(v))) return false;
  // 感知亮度（ITU-R BT.601）
  return (r * 0.299 + g * 0.587 + b * 0.114) / 255 < 0.62;
}

function spawnOverlay(msg) {
  const overlay = $('#danmakuOverlay');
  if (!overlay || overlay.childElementCount >= MAX_OVERLAY_NODES || danmakuFlights.busy()) return;
  const node = document.createElement('span');
  node.className = 'danmaku-float';
  node.textContent = msg.content;
  if (msg.color) {
    node.style.color = msg.color;
    // 深色弹幕（平台发的黑字）配浅色描边，浅色弹幕配深色描边——
    // 弹幕永远压在视频上，不能靠主题来决定描边方向
    if (isDarkColor(msg.color)) {
      node.style.setProperty('--dm-stroke', 'rgba(255, 255, 255, .55)');
      node.style.setProperty('--dm-shadow', '0 0 3px rgba(255, 255, 255, .85), 0 1px 2px rgba(255, 255, 255, .45)');
    }
  }
  // 区域决定弹道可用高度：顶部约 1/3、半屏约 1/2、全部接近满屏
  const spread = { top: 32, half: 52, full: 86 }[danmakuStyle.area] || 52;
  if (window.hubMotion?.reduced) {
    const height = Math.ceil(danmakuStyle.fontSize * 1.6 + 6);
    const lanes = Math.max(1, Math.min(4, Math.floor(overlay.clientHeight * spread / 100 / height)));
    const taken = new Set(Array.from(overlay.children, child => child.style.top));
    let lane = 0;
    while (lane < lanes && taken.has(`${lane * height}px`)) lane++;
    if (lane === lanes) return;
    node.style.top = `${lane * height}px`;
  } else if (node.animate && typeof ResizeObserver === 'function') {
    return danmakuFlights.add(overlay, node, () => danmakuStyle) ? node : null;
  } else {
    node.classList.add('dm-fallback');
    node.style.top = Math.random() * spread + '%';
    node.style.animationDuration = (15 - danmakuStyle.speed * .5) + 's';
  }
  overlay.appendChild(node);
  node.addEventListener('animationend', () => node.remove(), { once: true });
  return node;
}

/* ---------------- 观看偏好：按直播间记忆 ---------------- */

// 每个直播间记住自己的音量、清晰度、线路、悬浮弹幕和弹幕四项样式。
// 存在服务端的数据目录里而不是 localStorage —— 桌面端每次启动是随机端口，
// 而 localStorage 按 origin（含端口）隔离，端口一换偏好就全丢了。
// 服务端读写是异步的，所以这里用一个内存副本给同步代码（进房间要立刻套用），
// 后台再慢慢往服务端推，拖音量滑块这种高频操作也不会一直写文件。
let roomPrefsCache = null; // null = 还没拉过
let roomPrefsLoading = null;
const roomPrefsTimer = new Map();
const roomPrefsPending = new Map(); // key -> 累积待发送的 patch

async function loadRoomPrefs({ force = false, preload = false } = {}) {
  if (roomPrefsCache && !force) return roomPrefsCache;
  if (roomPrefsLoading && !force) {
    const pending = await roomPrefsLoading;
    if (pending || preload) return pending;
    return loadRoomPrefs();
  }
  roomPrefsLoading = (async () => {
    try {
      const data = await api('/api/prefs');
      roomPrefsCache = data && typeof data === 'object' ? data : {};
    } catch {
      if (preload) return null;
      // 拉不到就当成还没有偏好，本次会话内仍然记得住
      roomPrefsCache = roomPrefsCache || {};
    } finally {
      roomPrefsLoading = null;
    }
    return roomPrefsCache;
  })();
  return roomPrefsLoading;
}

function readRoomPrefs(key) {
  if (!key) return null;
  return roomPrefsCache?.[key] || null;
}

/**
 * 更新内存副本，再节流推给服务端（拖音量滑块是连续事件，没必要每帧写一次文件）。
 * 注意要把这段时间内的改动**累积**起来一起发：直接覆盖的话，
 * 「拖音量 → 拖字号」里只有最后一项会被发出去，前面的就丢了。
 */
function patchRoomPrefs(key, patch) {
  if (!key) return;
  if (!roomPrefsCache) roomPrefsCache = {};
  const prev = roomPrefsCache[key] || {};
  const next = { ...prev, ...patch };
  if (patch.danmaku) next.danmaku = { ...(prev.danmaku || {}), ...patch.danmaku };
  next.updatedAt = Date.now();
  roomPrefsCache[key] = next;

  const queued = roomPrefsPending.get(key) || {};
  const merged = { ...queued, ...patch };
  if (patch.danmaku) merged.danmaku = { ...(queued.danmaku || {}), ...patch.danmaku };
  roomPrefsPending.set(key, merged);

  clearTimeout(roomPrefsTimer.get(key));
  roomPrefsTimer.set(key, setTimeout(() => flushRoomPrefs(key), 400));
}

/** 把一个房间攒下的改动立刻发出去 */
function flushRoomPrefs(key) {
  const patch = roomPrefsPending.get(key);
  if (!patch) return;
  clearTimeout(roomPrefsTimer.get(key));
  roomPrefsPending.delete(key);
  roomPrefsTimer.delete(key);
  api(`/api/prefs?room=${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).catch(() => {
    /* 服务没起来也不影响本次会话 */
  });
}

/** 关页面/退出 App 前把还没落盘的改动补发，避免最后那几百毫秒的调整白调 */
function flushAllRoomPrefs() {
  for (const key of [...roomPrefsPending.keys()]) flushRoomPrefs(key);
}

const currentRoomKey = () => state.currentRoom?.key || '';

/** 音量落在 0~1，脏数据不信任 */
const clampVolume = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, n));
};

/**
 * 进入直播间时把上次的配置恢复回去。
 * 没有记录的房间沿用全局默认值（以往的行为），不会因为改了这个功能就变样。
 */
function applyRoomPrefs(room) {
  const prefs = readRoomPrefs(room.key) || {};
  setFitMode(prefs.fit);
  const video = $('#watchVideo');

  // 弹幕样式：本房间的优先，没调过的房间用出厂默认值，
  // 不带任何「上次调到哪」的历史包袱，房间之间互不串味
  danmakuStyle = { ...DANMAKU_STYLE_DEFAULT, ...(prefs.danmaku || {}) };
  applyDanmakuStyle();
  syncDanmakuSettingsUI();

  // 声音：调过的房间恢复当时的音量/静音；没调过就保持「先进去再说」的静音策略
  if (typeof prefs.volume === 'number' || prefs.soundUserSet) {
    player.applyingPrefs = true; // 自己写的不算用户改动，别回写覆盖
    const volume = clampVolume(prefs.volume);
    if (volume !== null) video.volume = volume;
    video.muted = Boolean(prefs.muted);
    player.soundUserSet = Boolean(prefs.soundUserSet);
    setTimeout(() => {
      player.applyingPrefs = false;
    }, 0);
  } else {
    // 第一次进的房间回到出厂状态（满音量、静音起步），
    // 不能让 video 元素把上一个房间调过的音量带过来
    player.soundUserSet = false;
    player.applyingPrefs = true;
    video.volume = 1;
    video.muted = true;
    setTimeout(() => {
      player.applyingPrefs = false;
    }, 0);
  }

  player.lastVolume = video.volume || 0.25;

  // 线路（清晰度要等服务端返回可选档位后再套用，见 loadWatchRoom）
  player.line = Number(prefs.line) || 0;
  player.userPaused = false;
  syncSoundUI();
}

/** 记住当前房间的声音设置 */
function saveSoundPrefs() {
  if (player.applyingPrefs) return; // 正在恢复记忆，别把记忆写回去
  const video = $('#watchVideo');
  patchRoomPrefs(currentRoomKey(), {
    volume: clampVolume(video.volume) ?? 1,
    muted: video.muted,
    soundUserSet: player.soundUserSet,
  });
}

/* ---------------- 悬浮弹幕设置 ---------------- */

// 注：早期版本把弹幕样式存在 livehub:danmaku-style 这一全局键里，
// 现在改为按直播间分别记忆（livehub:room-prefs:v1），旧键值不再读写，留在 localStorage 里无害。
const DANMAKU_STYLE_DEFAULT = { opacity: 100, fontSize: 14, speed: 10, area: 'half' };
let danmakuStyle = { ...DANMAKU_STYLE_DEFAULT };

function loadDanmakuStyle() {
  danmakuStyle = { ...DANMAKU_STYLE_DEFAULT };
}

function saveDanmakuStyle(patch) {
  danmakuStyle = { ...danmakuStyle, ...patch };
  // 只记到当前直播间名下：不同房间的偏好互不干扰，
  // 不去更新那个全局默认值，否则换个房间就把上一个房间的设置带过去了
  patchRoomPrefs(currentRoomKey(), { danmaku: patch });
  applyDanmakuStyle();
  syncDanmakuSettingsUI();
}

/** 字号与透明度走 CSS 变量，区域和速度由 spawnOverlay 读 */
function applyDanmakuStyle() {
  const overlay = $('#danmakuOverlay');
  if (!overlay) return;
  overlay.style.setProperty('--dm-opacity', String(danmakuStyle.opacity / 100));
  overlay.style.setProperty('--dm-size', `${danmakuStyle.fontSize}px`);
  danmakuFlights.refresh(overlay, danmakuStyle);
}

/**
 * 滑杆填充：把当前值换算成百分比写进 --p，CSS 用它把轨道切成
 * 「已选段（亮）」和「未选段（淡）」——不然看不出值占了多少。
 */
function paintRange(node) {
  if (!node) return;
  const min = Number(node.min) || 0;
  const max = Number(node.max) || 100;
  const value = Number(node.value);
  const p = max > min ? ((value - min) / (max - min)) * 100 : 0;
  node.style.setProperty('--p', `${Math.max(0, Math.min(100, p)).toFixed(2)}%`);
}

/**
 * 滑杆交互：输入时同步填充；拖动/聚焦时给整行加状态类，
 * 让右侧数值从灰变亮（操作有即时反馈）。
 */
function wireRange(node) {
  if (!node) return;
  paintRange(node);
  const row = node.closest('.pop-row');
  const on = () => { paintRange(node); row?.classList.add('is-dragging'); };
  const off = () => row?.classList.remove('is-dragging');
  node.addEventListener('input', on);
  node.addEventListener('pointerdown', on);
  node.addEventListener('pointerup', off);
  node.addEventListener('pointercancel', off);
  node.addEventListener('blur', off);
  node.addEventListener('keydown', on);
  node.addEventListener('keyup', off);
}

/** 把设置回写到面板控件上 */
function syncDanmakuSettingsUI() {
  const setValue = (id, value) => {
    const node = $(id);
    if (node) node.value = String(value);
  };
  setValue('#dmOpacity', danmakuStyle.opacity);
  setValue('#dmFontSize', danmakuStyle.fontSize);
  setValue('#dmSpeed', danmakuStyle.speed);
  for (const id of ['#dmOpacity', '#dmFontSize', '#dmSpeed']) paintRange($(id));
  const texts = { '#dmOpacityVal': `${danmakuStyle.opacity}%`, '#dmFontSizeVal': `${danmakuStyle.fontSize}px`, '#dmSpeedVal': `${danmakuStyle.speed}` };
  for (const [id, text] of Object.entries(texts)) {
    const node = $(id);
    if (node) node.textContent = text;
  }
  const seg = $('#dmArea');
  if (seg) {
    seg.querySelectorAll('button').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.area === danmakuStyle.area);
    });
  }
}

/* ---------------- 播放器：清晰度与线路 ---------------- */

// 各平台的清晰度参数名不同，切换时带着它重新取流
const QUALITY_PARAM = { bilibili: 'qn', douyu: 'rate', huya: 'ratio' };

const qualityStorageKey = (platform) => `livehub:quality:${platform}`;

function readQualityPreference(platform) {
  try {
    return localStorage.getItem(qualityStorageKey(platform)) || '';
  } catch {
    return '';
  }
}

function saveQualityPreference(platform, quality) {
  try {
    if (quality) localStorage.setItem(qualityStorageKey(platform), quality);
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
}

function resolveUrl(room, quality) {
  const base =
    `/api/resolve?platform=${encodeURIComponent(room.platform)}` +
    `&room=${encodeURIComponent(room.roomId)}`;
  const param = QUALITY_PARAM[room.platform];
  if (!quality || !param) return base;
  return `${base}&${param}=${encodeURIComponent(quality)}`;
}

/** 抖音一次下发全部档位，本地过滤即可；其余平台服务端已按档位返回 */
function currentQualityStreams() {
  if (player.qualityMode !== 'local' || !player.quality) return player.streams;
  const matched = player.streams.filter((stream) => stream.quality === player.quality);
  return matched.length ? matched : player.streams;
}

// 旧版只保存序号，换档后同一序号未必对应同一种协议。
function douyinProtocol() {
  const value = readRoomPrefs(currentRoomKey())?.douyinProtocol;
  return value === 'flv' || value === 'hls' ? value : 'auto';
}

function selectDouyinLine() {
  const lines = currentQualityStreams();
  const type = douyinProtocol() === 'hls' ? 'hls' : 'flv';
  const index = lines.findIndex(s => s.type === type && !s.unavailable);
  player.line = index >= 0 ? index : Math.max(0, lines.findIndex(s => !s.unavailable));
}

// 只在本次自动起播失败时切一次。复用已解析的同档地址，不改房间偏好。
function tryDouyinHls() {
  if (state.currentRoom?.platform !== 'douyin' || player.phase !== 'starting' ||
      player.userPaused || player.autoplayBlocked || player.needsReconnect ||
      isBrowserOffline() || douyinProtocol() !== 'auto') return false;
  const lines = currentQualityStreams();
  const primary = lines[player.line];
  if (primary?.type !== 'flv') return false;
  const backup = lines.findIndex(s => s.type === 'hls' && !s.unavailable && s.quality === primary.quality);
  if (backup < 0) return false;
  player.line = backup;
  renderQualityControls();
  showQualityHint('FLV 暂不可用，已切换至 HLS');
  if (player.firstFrameSession) {
    player.firstFrameSession.retried = true;
    player.firstFrameSession.retries++;
  }
  playStream(lines[backup]);
  return true;
}

function lineLabel(stream, index) {
  const qualityName = player.qualities.find((q) => q.id === player.quality)?.name || '';
  let label = stream.name || `线路 ${index + 1}`;
  // 「超清 · HLS」这种前缀在选择清晰度后就是废话，只留传输方式/CDN
  if (qualityName && label.startsWith(qualityName)) {
    label = label.slice(qualityName.length).replace(/^[\s·]+/, '');
  }
  return label || `线路 ${index + 1}`;
}

/**
 * 清晰度和线路合并进同一个弹出菜单：按钮上只显示当前档位，
 * 选项用按钮列表渲染（原来的两个 <select> 常驻要占 177px，图标化后不必再挤）。
 */
function renderQualityControls() {
  const btn = $('#qualityBtn');
  const qualityList = $('#qualityOptions');
  const lineList = $('#lineOptions');

  if (player.qualities.length) {
    const current = player.quality || player.qualities[0].id;
    qualityList.innerHTML = player.qualities
      .map(
        (q) =>
          `<button type="button" data-quality="${escapeHTML(q.id)}" class="${q.id === current ? 'is-active' : ''}">${escapeHTML(q.name)}</button>`,
      )
      .join('');
    btn.textContent = player.qualities.find((q) => q.id === current)?.name || '自动';
    btn.disabled = player.qualities.length < 2;
  } else {
    qualityList.innerHTML = '<button type="button" class="is-active" disabled>自动</button>';
    btn.textContent = '自动';
    btn.disabled = true;
  }

  const lines = currentQualityStreams();
  if (lines.length > 1) btn.disabled = false;
  if (!Number.isInteger(player.line) || player.line < 0 || player.line >= lines.length) player.line = 0;
  $('#lineTitle').hidden = lineList.hidden = lines.length < 2;
  btn.title = lines.length > 1 ? '清晰度与线路 · ' + lineLabel(lines[player.line], player.line) : '清晰度';
  btn.ariaLabel = btn.title + ' · ' + btn.textContent;
  const douyin = state.currentRoom?.platform === 'douyin';
  const auto = douyin && douyinProtocol() === 'auto';
  const activeProtocol = lines[player.line]?.type === 'hls' ? 'HLS' : 'FLV';
  const autoButton = douyin
    ? `<button type="button" data-line="auto" class="${auto ? 'is-active' : ''}">自动${auto ? ' · ' + activeProtocol : ''}</button>`
    : '';
  lineList.innerHTML = autoButton + lines
    .map(
      (stream, index) =>
        `<button type="button" data-line="${index}" class="${!auto && index === player.line ? 'is-active' : ''}">${escapeHTML(lineLabel(stream, index))}</button>`,
    )
    .join('');
}

function showQualityHint(text) {
  const node = $('#qualityHint');
  node.textContent = text || '';
  node.hidden = !text;
}

async function loadDouyuLines(url, signal) {
  try {
    const data = await api(url + '&lines=extra', { signal });
    return data.streams || [];
  } catch {
    // 备用加载失败时仍保留已经拿到的主线路。
    return [];
  }
}

async function loadWatchRoom(room, options = {}) {
  if (state.currentRoom?.key !== room.key || (player.phase === 'preparing' && !options.fromEntry)) return;
  clearRetryTimer();
  clearOfflineTimer();
  const attempt = playback.begin(room.key, options);
  const { controller, requestId } = attempt;
  player.phase = 'resolving';
  if (options.quality != null) player.quality = options.quality;
  if (!options.isReconnect && !options.fromOfflineRetry) {
    player.recoveryWakeUsed = false;
    player.reconnectAttempt = 0;
    player.awaitingHealthyPlay = false;
    lastReconnectAt = 0;
  }

  try {
    if (isBrowserOffline()) return handleNetworkOffline();
    // 优先用这个直播间上次选的清晰度，其次才是同平台的通用偏好
    await loadRoomPrefs();
    if (requestId !== player.requestId) return;
    const preferred =
      options.quality ?? readRoomPrefs(room.key)?.quality ?? readQualityPreference(room.platform);
    clearPlayerEngine();
    showPlayerMessage('正在获取直播流…');

    const url = resolveUrl(room, preferred);
    attempt.resolving();
    const data = await api(url + (options.fresh ? '&fresh=1' : ''), { signal: controller.signal, priority: 'high' });
    if (requestId !== player.requestId) return;
    // 取流计时止于目标线路数据返回。更新房间资料和绘制界面属于后续阶段。
    let linesReadyAt = monotonicNow();
    const cachedRoom = state.rooms.find((item) => item.key === room.key);
    const sidebarChanged = cachedRoom && (
      cachedRoom.live !== !!data.live || uncertainLive(cachedRoom) ||
      (data.anchor || room.anchor) !== cachedRoom.anchor ||
      (data.title || room.title) !== cachedRoom.title ||
      (data.avatar || room.avatar) !== cachedRoom.avatar
    );
    Object.assign(room, {
      title: data.title || room.title,
      anchor: data.anchor || room.anchor,
      avatar: data.avatar || room.avatar,
      pending: false,
      lastError: data.anchor || room.anchor ? '' : room.lastError,
      cover: data.cover || room.cover,
      coverAlt: data.cover ? data.coverAlt : room.coverAlt,
      area: data.area || room.area,
      failure: null, status: data.live ? 'live' : 'offline',
      live: !!data.live,
      online: data.live ? Number(data.online) || room.online || 0 : 0,
      lastChecked: Date.now(),
    });
    updateText($('#watchTitle'), roomName(room));
    updateText($('#watchAnchor'), [creatorName(room), room.area].filter(Boolean).join(' · '));
    setWatchAvatar(room);
    updateText($('#watchLiveState'), data.live ? '正在直播' : '暂未开播');
    if (cachedRoom) Object.assign(cachedRoom, {
      title: room.title, anchor: room.anchor, cover: room.cover, coverAlt: room.coverAlt, area: room.area,
      avatar: room.avatar, pending: false, lastError: room.lastError,
      failure: null, status: room.status, live: room.live, online: room.online, lastChecked: room.lastChecked,
    });
    if (sidebarChanged) renderSidebar();
    if (recoveryTimer !== null || state.rooms.some(needsRecheck)) scheduleCatalogRecovery(true);
    if (!data.live) {
      clearFirstFrameSession();
      player.phase = 'waiting-live';
      player.reconnectAttempt = 0;
      clearRetryTimer();
      $('#playerMessage').classList.add('is-error');
      showPlayerMessage('主播当前未开播', 'error');
      updateText($('#playerStatus'), '暂未开播');
      scheduleOfflineRetry(room);
      return;
    }
    player.platform = room.platform;
    player.qualities = Array.isArray(data.qualities) ? data.qualities : [];
    player.quality = data.quality || player.qualities[0]?.id || '';
    player.qualityMode = data.qualityMode || 'remote';
    const previousLine = options.isReconnect ? player.streams[player.line] : null;
    player.streams = Array.isArray(data.streams) ? data.streams : [];
    if (room.platform === 'bilibili') {
      const savedLine = readRoomPrefs(room.key)?.line;
      // 重新解析后 CDN 排序可能变化。首次自动恢复保留同档协议，
      // 原线路不可用或恢复失败时仍允许按新结果回退。
      let selected = savedLine == null ? -1 :
        player.streams.findIndex(s => !s.unavailable && s.lineIndex === savedLine);
      if (selected < 0 && previousLine && !player.reconnectAttempt) {
        selected = player.streams.findIndex(s => !s.unavailable && s.type === previousLine.type &&
          String(s.qn) === String(previousLine.qn) && (s.qn == null || String(s.qn) === player.quality));
      }
      player.line = selected < 0 ? 0 : selected;
    }
    // 抖音这类在前端过滤档位的平台，清晰度参数不会发给服务端，
    // 上次选过什么只能这里补回去
    const rememberedQuality = options.quality ?? readRoomPrefs(room.key)?.quality;
    if (
      player.qualityMode === 'local' &&
      rememberedQuality &&
      player.qualities.some((q) => q.id === rememberedQuality)
    ) {
      player.quality = rememberedQuality;
    }

    if (room.platform === 'douyu') setDouyuLoginExpired(false);
    if (room.platform === 'douyin') selectDouyinLine();

    // 主线路直接播放。只有明确记住了备用线路时，才在起播前等候它。
    const savedLine = room.platform === 'douyu' ? readRoomPrefs(room.key)?.line : 0;
    let hint = data.qualityNote || '';
    if (savedLine > 0) {
      if (data.hasAlternates) {
        const extra = await loadDouyuLines(url, controller.signal);
        if (requestId !== player.requestId) return;
        linesReadyAt = monotonicNow();
        player.streams.push(...extra);
      }
      const selected = player.streams.findIndex(s => s.lineIndex === savedLine);
      player.line = selected < 0 ? 0 : selected;
      if (selected < 0) hint = [hint, '上次选择的线路不可用，已改用主线路'].filter(Boolean).join(' · ');
    }
    renderQualityControls();
    showQualityHint(hint);

    if (!player.streams.length) throw new Error('平台没有返回可用播放线路');
    // 备用线路可以后台加载，主线路已经能独立报告播放故障。
    player.phase = 'starting';
    if (player.userPaused) {
      clearFirstFrameSession();
      player.phase = 'interrupted';
      return;
    }
    attempt.resolved(linesReadyAt);
    playStream(currentQualityStreams()[player.line]);
    if (data.hasAlternates && !savedLine) {
      const extra = await loadDouyuLines(url, controller.signal);
      if (requestId !== player.requestId || !extra.length) return;
      player.streams.push(...extra);
      renderQualityControls();
    }
  } catch (error) {
    if (requestId !== player.requestId || controller.signal.aborted || error?.name === 'AbortError') return;
    const network = networkKinds.has(error.failure);
    const message = network ? '网络连接异常，正在自动重连…' : (error.message || '直播流连接失败').slice(0, 80);
    if (network) {
      const cached = state.rooms.find(item => item.key === room.key);
      if (cached) {
        const changed = !uncertainLive(cached);
        Object.assign(cached, { status: 'unknown', failure: error.failure, lastChecked: Date.now() });
        if (changed) renderSidebar();
        scheduleCatalogRecovery();
      }
    }
    showPlayerMessage(message, 'error');
    updateText($('#watchLiveState'), '连接失败');
    // 服务端已尝试恢复，或平台要求用户操作。停止重连和未开播轮询，保留手动入口。
    if (error.retryable === false) {
      if (error.code === 'DOUYU_LOGIN_EXPIRED') setDouyuLoginExpired(true);
      const cached = state.rooms.find(item => item.key === room.key);
      if (cached && error.roomStatus && !['ROOM_CHANGED', 'ROOM_MISMATCH', 'SESSION_CHANGED', 'DOUYU_LOGIN_EXPIRED'].includes(error.code)) {
        Object.assign(cached, { status: error.roomStatus, failure: 'manual', lastError: message, lastChecked: Date.now() });
        renderSidebar();
      }
      clearFirstFrameSession();
      player.phase = 'manual';
      showQualityHint('');
      return;
    }
    if (player.userPaused) {
      clearFirstFrameSession();
      player.phase = 'interrupted';
      return;
    }
    if (options.fromOfflineRetry) {
      player.phase = 'waiting-live';
      clearFirstFrameSession();
      scheduleOfflineRetry(room);
      return;
    }
    if (isRetryableResolveError(error)) {
      attempt.retrying();
      const retryReason = network ? '正在重新连接' : room.platform === 'huya' ? '虎牙直播流暂不可用，正在自动重试…' : '网络连接异常，正在自动重试…';
      scheduleReconnectRetry(retryReason);
    } else {
      clearFirstFrameSession();
    }
  } finally {
    if (requestId === player.requestId) {
      attempt.finish();
      if (player.resolving) player.phase = 'manual';
    }
  }
}

/** 切换清晰度：抖音本地切，其余平台带参数重新取流 */
async function changeQuality(quality) {
  const room = state.currentRoom;
  if (!room || player.resolving || player.manualRetryRequired || player.hostOffline) return;
  saveQualityPreference(room.platform, quality);
  patchRoomPrefs(room.key, { quality });
  if (player.qualityMode === 'local') {
    clearFirstFrameSession();
    player.quality = quality;
    if (room.platform === 'douyin') selectDouyinLine();
    renderQualityControls();
    playStream(currentQualityStreams()[player.line]);
    return;
  }
  await loadWatchRoom(room, { quality });
}

/**
 * 直播看门狗：
 * 1. FLV 追帧时 mpegts 可能把播放器卡在 paused（有数据但不前进），直接拉起来；
 * 2. 虎牙已把 FLV 端点改成「一次性切片」——duration 是个有限值，播完就停，
 *    此时重新解析流地址，避免反复播放同一段。
 */
// 直播位置落后直播点的容忍值。
// 注意 HLS 直播的 buffer 本来就领先播放点十几秒（hls.js liveSyncDurationCount=3），
// 阈值设在个位数会导致每轮采样都 seek 一次，画面几秒一卡。
// 这里只兜「真的跑偏了」的情况，正常延迟交给播放器自己维持。
const LIVE_LAG_LIMIT = 60;

/** 直播点：取 seekable/buffered 最后一个区间的末尾 */
function liveEdgeOf(video) {
  const ranges = video.seekable && video.seekable.length ? video.seekable : video.buffered;
  if (!ranges || !ranges.length) return 0;
  return ranges.end(ranges.length - 1);
}

function startPlayWatchdog() {
  stopPlayWatchdog();
  player.lastTime = null;
  player.watchdog = setInterval(() => {
    const video = $('#watchVideo');
    if (!video || !state.currentRoom || player.userPaused) return;

    const duration = Number(video.duration);
    // 虎牙的 FLV 连接会被服务端在固定时长后关掉（实测 127.7s），
    // duration 从 Infinity 变成有限值就是信号。播到末尾如果不做处理，
    // 播放器会 seek 回 0 重播 —— 这就是「看几分钟倒退回几分钟前、延迟 100s」。
    //
    // 但不能只看「duration 有限」：B站的 HLS 直播 duration 也是有限值，
    // 只不过它会一直增长（17→77→137→197…）。所以再加一条「duration 停住不动」，
    // 才算是分片流真的结束了。
    if (duration !== player.lastDuration) {
      player.lastDuration = duration;
      player.durationStableAt = Date.now();
    }
    const finite =
      Number.isFinite(duration) &&
      duration > 0 &&
      duration < 600 &&
      Date.now() - (player.durationStableAt || 0) > 12000 &&
      video.currentTime >= duration - 1.5;
    if (finite) {
      stopPlayWatchdog();
      handleFiniteStream(duration);
      return;
    }

    if (video.paused && video.readyState >= 3 && !player.autoplayBlocked) video.play().catch(() => {});

    const edge = liveEdgeOf(video);
    if (!edge) { player.lastTime = video.currentTime; return; }

    // 连续 1 分钟健康播放就重置「短片段」计数（借鉴 simple_live 的做法）：
    // 周期性断流恢复后不该被历史失败连坐——否则几次断流之后就被误判
    // 「线路不行」退去官方页，但其实每次都恢复得好好的。
    if (!video.paused && video.readyState >= 3) {
      if (!player.healthySince) player.healthySince = Date.now();
      else if (Date.now() - player.healthySince >= 60000 && player.shortStreams) {
        player.shortStreams = 0;
        console.info('[player] 播放已稳定 60s，重置重连失败计数');
      }
    } else {
      player.healthySince = 0;
    }

    // 播放位置倒退（流被重新加载 / buffer 被清掉后回到旧位置）：直接拉回直播点。
    // 这是「看了几分钟突然退回几分钟前」的那个症状，不管上游怎么变，位置不能往回走。
    if (player.lastTime !== null && video.currentTime < player.lastTime - 10 && video.currentTime < edge - 10) {
      console.warn('[player] 播放位置倒退', player.lastTime.toFixed(1), '→', video.currentTime.toFixed(1));
      if (Number.isFinite(duration) && duration > 0) {
        // 分片流从头重播：seek 回切片末尾没有意义（那里没新数据了），只能重新取流
        stopPlayWatchdog();
        reconnectLiveStream('播放位置回退，正在重新连接…');
        return;
      }
      video.currentTime = Math.max(0, edge - 0.5);
      player.lastTime = video.currentTime;
      return;
    }

    // 缓冲越积越多（延迟持续增大）：连续几轮都超阈值才追，避免网络抖动时误跳。
    // 落点留 3 秒余量，直接跳 buffer 最末端会落在未缓冲区，反而卡一下。
    if (edge - video.currentTime > LIVE_LAG_LIMIT) {
      player.lagHits = (player.lagHits || 0) + 1;
      if (player.lagHits >= 3) {
        player.lagHits = 0;
        video.currentTime = Math.max(0, edge - 3);
        player.lastTime = video.currentTime;
        return;
      }
    } else {
      player.lagHits = 0;
    }
    player.lastTime = video.currentTime;
  }, 2500);
}

// 重连节流与指数退避：避免断流时打爆接口，也避免重试被旧冷却吞掉
const RECONNECT_BASE_MS = 1500;
const RECONNECT_MAX_MS = 30_000;
const RECONNECT_MAX_ATTEMPTS = 8;
const RECONNECT_THROTTLE_MS = 2500;
let lastReconnectAt = 0;
let lastOnlineReconnectAt = 0;

function isBrowserOffline() {
  return Boolean(player.networkOffline) || (typeof navigator !== 'undefined' && navigator.onLine === false);
}

function isRetryableResolveError(error) {
  if (!error || error.name === 'AbortError') return false;
  const status = Number(error.status) || 0;
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
  if (status === 408 || status === 429 || status >= 500) return true;
  if (error instanceof TypeError) return true;
  const text = String(error.message || '');
  return /网络|连接|超时|timeout|fetch|econn|enotfound|ehostunreach|eai_again|temporar|不可用|中断|没有返回可用播放线路/i.test(text);
}

function scheduleReconnectRetry(reason, { delay, minDelay = 0, fromStall = false } = {}) {
  const room = state.currentRoom;
  if (!room || $('#watchPage')?.hidden || player.userPaused || player.hostOffline) return;
  if (isBrowserOffline()) return handleNetworkOffline();
  if (player.manualRetryRequired || player.retryTimer || player.deferredRetry) return;
  if (player.reconnectAttempt >= RECONNECT_MAX_ATTEMPTS) {
    player.phase = 'exhausted';
    clearFirstFrameSession();
    showPlayerMessage('多次重连失败，请检查网络后点击「重连」', 'error');
    showQualityHint('自动重连已暂停，网络恢复后可自动继续');
    return;
  }
  const attempt = player.reconnectAttempt;
  // 网卡上线早于外网恢复。短期缩短前几次等待，保留后续长退避及总次数限制。
  const fast = Date.now() < player.networkRecoveryUntil;
  const exponent = fast && attempt > 0 ? Math.max(1, attempt - 3) : attempt;
  const backoff = delay ?? Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** exponent));
  const waitMs = Math.max(backoff, minDelay);
  player.phase = 'retry';
  const requestId = player.requestId;
  const roomKey = room.key;
  const seconds = Math.max(1, Math.round(waitMs / 1000));
  showQualityHint(`${reason || '直播流连接中断'}（${seconds} 秒后自动重试）`);
  const retry = () => {
    if (player.retryTimer !== timer && player.deferredRetry !== retry) return;
    player.retryTimer = null;
    player.deferredRetry = null;
    if (requestId !== player.requestId || state.currentRoom?.key !== roomKey) return;
    if (player.userPaused || player.hostOffline || player.manualRetryRequired) return;
    // 未起播或画面停滞的重试等回前台再执行。已起播的断流和小窗仍需恢复声音。
    if (isDocumentHidden() && (!player.playedInRoom || fromStall) &&
        document.pictureInPictureElement !== $('#watchVideo')) {
      player.deferredRetry = retry;
      return;
    }
    player.reconnectAttempt = attempt + 1;
    reconnectLiveStream(reason || '正在自动重连直播流…', { fromRetry: true });
  };
  const timer = player.retryTimer = setTimeout(retry, waitMs);
}

function handleNetworkOffline() {
  player.lowBufferSince = 0;
  if (!player.networkOffline && !state.currentRoom) toast('网络已断开，恢复后将自动更新直播状态');
  player.networkOffline = true;
  scheduleCatalogRecovery();
  // 进房初始化结束后会再次检查网络。在此之前不能让 online 抢走进房请求。
  if (player.phase === 'preparing') return;
  if (!state.currentRoom || $('#watchPage')?.hidden || player.hostOffline || player.manualRetryRequired) return;
  clearRetryTimer();
  player.phase = 'network';
  playback.offline();
  // 停掉引擎自身的下载重试，旧流迟到的 playing 也不能取消恢复计划。
  if (player.engineEvents) clearPlayerEngine();
  showPlayerMessage(player.userPaused ? '网络已断开，播放已暂停' : '网络已断开，等待恢复后自动重连…', 'error');
  showQualityHint('');
  updateText($('#watchLiveState'), '网络断开');
}

function recoverRoomConnections() {
  catalogWakePending = true;
  refreshDueRooms();
  if (state.rooms.some(needsRecheck)) scheduleCatalogRecovery(true);
  const room = state.currentRoom;
  if (!room || room.key !== danmaku.roomKey || player.manualRetryRequired || player.hostOffline) return;
  if (room.platform === 'douyin') {
    // 重载官方页会更换取流会话，不能使在途解析失效。
    if (!player.resolving && danmaku.shadowRoom && String(room.roomId) === danmaku.shadowRoom) {
      window.livehub?.danmaku?.recover?.(danmaku.shadowRoom).catch(() => {});
    }
  } else {
    window.livehub?.danmaku?.recoverChat?.(room.platform, room.roomId);
  }
}

function syncMissedOnline() {
  if (player.networkOffline && navigator.onLine === true) handleNetworkOnline();
}

function handleSystemResume() {
  if (navigator.onLine === false) return handleNetworkOffline();
  if (player.networkOffline) return handleNetworkOnline();
  recoverRoomConnections();
  // 网络接口切换时浏览器可能始终在线，仅提前执行已有的重试。
  if (player.phase === 'retry' && !player.userPaused && !isDocumentHidden()) {
    player.reconnectAttempt++;
    reconnectLiveStream('正在恢复播放…', { fromRetry: true });
  }
}

function handleNetworkOnline() {
  const wasOffline = player.networkOffline;
  player.networkOffline = false;
  // 重复 online 不得绕过退避或重载弹幕窗口。
  if (!wasOffline) return;
  recoverRoomConnections();
  if (!player.needsReconnect || player.hostOffline || player.manualRetryRequired) return;
  if (player.userPaused) {
    updateText($('#watchLiveState'), '已暂停');
    showPlayerMessage('网络已恢复，点击播放继续');
    return;
  }
  const reason = '网络已恢复，正在自动重连…';
  player.networkRecoveryUntil = Date.now() + 45_000;
  const elapsed = Date.now() - lastOnlineReconnectAt;
  if (lastOnlineReconnectAt && elapsed < RECONNECT_THROTTLE_MS) {
    scheduleReconnectRetry(reason, { delay: RECONNECT_THROTTLE_MS - elapsed });
    return;
  }
  lastOnlineReconnectAt = Date.now();
  player.reconnectAttempt = 0;
  player.shortStreams = 0;
  reconnectLiveStream(reason, { force: true });
}

let desktopMinimized = false;

// 部分系统在最小化过渡中仍会短暂停住静音视频。只追回这次新增的延迟，
// 同时要求媒体时钟落后、同一连续缓冲区变厚，避免将正常预载当成积压。
function trackMinimizedPlayback(minimized) {
  const st = player.stallState;
  if (!st) return;
  const start = st.minimizedSample;
  st.minimizedSample = null;
  const v = st.video;
  // Chromium 隐藏静音视频时也可能设置 paused。用户暂停看播放意图和会话序号。
  if (!player.flv || st.signal?.aborted || player.userPaused || player.autoplayBlocked ||
      player.needsReconnect || player.resolving || (v.paused && player.phase !== 'playing') ||
      v.ended || v.seeking || v.readyState < 3 || v.playbackRate !== 1 ||
      (!v.muted && v.volume > 0) || !v.buffered.length) return;
  const last = v.buffered.length - 1;
  const time = v.currentTime;
  if (v.buffered.start(last) > time) return;
  const depth = v.buffered.end(last) - time;
  const now = monotonicNow();
  if (minimized) {
    if (depth > 0) st.minimizedSample = { time, depth, now, seq: player.playSeq };
    return;
  }
  if (!start || start.seq !== player.playSeq || time < start.time) return;
  const lost = (now - start.now) / 1000 - (time - start.time);
  const excess = depth - Math.max(3, start.depth);
  const advance = Math.min(lost, excess);
  if (advance >= 1.5) {
    v.currentTime = time + advance;
    player.lastTime = v.currentTime;
  }
}

// Chromium 可能在最小化通知前后暂停静音视频。不要等下一次 2.5 秒看门狗，
// 也不在反复收到 pause 时循环调用 play。真正的暂停和拆流仍由原控制逻辑处理。
function resumeMinimizedPlayback() {
  const st = player.stallState;
  if (!desktopMinimized || !st || st.resumeTried || st.signal.aborted ||
      st.roomKey !== state.currentRoom?.key || player.phase !== 'playing' ||
      player.userPaused || player.autoplayBlocked || player.needsReconnect ||
      player.clearing || player.resolving || player.retryTimer || isBrowserOffline()) return;
  const v = st.video;
  if (!v.paused || v.ended || v.error || v.seeking || v.readyState < 3 ||
      (!v.muted && v.volume > 0)) return;
  st.resumeTried = true;
  v.play().catch(() => {});
}

function bindPlaybackRecovery() {
  // 启动前就断网时不会再收到 offline 事件。
  if (typeof navigator !== 'undefined' && navigator.onLine === false) player.networkOffline = true;
  window.livehub?.onMinimized?.(minimized => {
    if (desktopMinimized === minimized) return;
    desktopMinimized = minimized;
    trackMinimizedPlayback(minimized);
    if (minimized) resumeMinimizedPlayback();
    else if (player.stallState) player.stallState.resumeTried = false;
    handlePlaybackVisibility();
    if (minimized) flushAllRoomPrefs();
    scheduleCatalogRecovery(true);
  });
  $('#watchVideo').addEventListener('pause', resumeMinimizedPlayback);
  window.livehub?.onResume?.(handleSystemResume);
  window.addEventListener('focus', syncMissedOnline);
  window.addEventListener('offline', handleNetworkOffline);
  window.addEventListener('online', handleNetworkOnline);
  if (typeof document?.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handlePlaybackVisibility);
  }
  $('#watchVideo').addEventListener('error', () => {
    // 拆流时 video.load() 也会触发 error。只处理当前引擎的错误。
    if (!player.engineEvents) return;
    const video = $('#watchVideo');
    if (!player.clearing || video.error?.code === 2) {
      if (tryDouyinHls()) return;
      reconnectLiveStream('播放出错，正在自动重连…');
    }
  });
  $('#togglePlay').addEventListener('click', () => {
    const video = $('#watchVideo');
    player.userPaused = !!player.stallState?.realigning || !video.paused;
    player.autoplayBlocked = false;
    if (player.userPaused) {
      player.lowBufferSince = 0;
      if (player.stallState?.realigning) {
        player.stallState.realigning = false;
        syncPlayUI();
      }
      player.playSeq++;
      clearFirstFrameSession();
      clearRetryTimer();
      video.pause();
    } else if (player.needsReconnect) {
      player.playSeq++;
      player.reconnectAttempt = 0;
      player.stallRetry = false;
      reconnectLiveStream('正在重新连接直播流…', { force: true });
    } else {
      resetStallWindow();
      const signal = player.engineEvents?.signal;
      const roomKey = state.currentRoom?.key;
      const requestId = player.requestId;
      const playSeq = ++player.playSeq;
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err) => {
          if (
            signal?.aborted ||
            player.userPaused ||
            playSeq !== player.playSeq ||
            requestId !== player.requestId ||
            state.currentRoom?.key !== roomKey
          ) return;
          if (err?.name === 'NotAllowedError') {
            player.autoplayBlocked = true;
            showPlayerMessage('浏览器阻止了自动播放，请点击播放');
          }
        });
      }
    }
  });
}

// ---- 缓冲监控（不调倍速）----
// 不做 playbackRate 微调：起播就是 1.0 倍速，视频按原速播放。
// 只保留一件事——缓冲持续见底时降一档清晰度，避免真的卡死。
// 缓冲厚度交给起播预缓冲（stash）和自然积累决定。
// mpegts.js 的初始分发阈值按字节计，随后随吞吐量自适应调整。
const STASH_BYTES_BY_PLATFORM = { douyin: 6144, bilibili: 4096, huya: 3072, douyu: 3072 };
const BUF_STALL = 1.2;     // 低于此值视为见底
const BUF_STALL_MS = 8000; // 持续这么久就降档

let bufferTimer;
function startBufferController() {
  stopBufferController();
  bufferTimer = setInterval(tunePlaybackRate, 1000);
}
function stopBufferController() {
  player.lowBufferSince = 0;
  clearInterval(bufferTimer);
  bufferTimer = null;
}

function tunePlaybackRate() {
  const video = $('#watchVideo');
  // 只有同一次播放中连续观测到的低缓冲才触发降档，不能跨暂停或缓冲断点累加。
  let depth = 0;
  if (video && state.currentRoom && !video.paused && !video.seeking && !player.userPaused && !isBrowserOffline()) {
    const ranges = video.buffered;
    const time = video.currentTime;
    for (let i = (ranges?.length || 0) - 1; i >= 0; i--) {
      if (ranges.start(i) > time) continue;
      depth = ranges.end(i) - time;
      break;
    }
  }

  trackRecoveredLag(video, depth);
  // 抖音低延迟 FLV 可长期维持不足 1.2 秒的稳定缓冲。没有真实等待
  // 时不要仅凭厚度降档。降档冷却期间也不为下一档提前累计时间。
  const thinFlv = state.currentRoom?.platform === 'douyin' && player.flv;
  const recentWait = player.starveMarks.some(t => Date.now() - t < STARVE_WINDOW);
  if (!player.degrading && (!thinFlv || recentWait) && depth > 0 && depth < BUF_STALL) {
    player.lowBufferSince = player.lowBufferSince || Date.now();
    if (Date.now() - player.lowBufferSince > BUF_STALL_MS) {
      player.lowBufferSince = 0;
      degradeQuality();
    }
  } else {
    player.lowBufferSince = 0;
  }
}

// ---- 卡顿取证 ----
// 开发机上复现不出来的卡顿，靠现场数据定位。
// 每 0.5 秒采一次播放状态；画面停住 ≥0.8 秒、或播放器等数据（waiting）、
// 或缓冲快见底，就把前后 30 秒的状态发到本地服务落盘。
// 只写本地文件、不上传：userData/data/diagnostics.jsonl
const DIAG_SAMPLE_MS = 500;
const DIAG_FREEZE_MS = 800;
const DIAG_MAX = 60;          // 单次观看最多记这么多条，防刷

// 黑屏与假死检测阈值（基于单调时钟，复用现有 500ms 采样与 rVFC 回调，不新增竞争定时器）
const STALL_STARTUP_GRACE_MS = 12_000; // 起播宽限：拿到线路后长时间无视频帧
const STALL_FREEZE_MS = 10_000;        // 起播后持续停滞
const STALL_FRAME_STUCK_MS = 10_000;   // 播放头仍前进但视频帧停止更新
const STALL_SLEEP_GAP_MS = 5_000;      // 睡眠唤醒或后台节流引起的时钟突跳
const STALL_RECOVERY_FRAMES = 4;       // 持续恢复需连续收到足够的有效帧信号
const STALL_RECOVERY_MS = 3_000;       // 持续出帧的最短观察时间
const STALL_RECOVERY_MAX_GAP_MS = 1_500; // 容许低帧率及采样抖动，超过间隔只重新观察
const STALL_RECOVERY_ADVANCE_S = 1.0;  // 持续恢复需播放时间稳定推进

function isDocumentHidden() {
  return desktopMinimized || (typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden'));
}

function readRenderedVideoFrames(video) {
  if (typeof video?.getVideoPlaybackQuality !== 'function') return null;
  try {
    const quality = video.getVideoPlaybackQuality();
    const total = quality?.totalVideoFrames;
    if (!Number.isFinite(total) || total < 0) return null;
    const dropped = Number.isFinite(quality?.droppedVideoFrames) && quality.droppedVideoFrames >= 0
      ? quality.droppedVideoFrames
      : 0;
    return Math.max(0, total - dropped);
  } catch {
    return null;
  }
}

function armStallMonitor(video, signal) {
  const now = monotonicNow();
  const wallNow = Date.now();
  const qualityFrames = readRenderedVideoFrames(video);
  const hasRvfc = typeof video?.requestVideoFrameCallback === 'function';
  const hasQuality = qualityFrames !== null;
  const currentTime = Number(video?.currentTime) || 0;
  player.stallState = {
    signal,
    video,
    roomKey: state.currentRoom?.key || '',
    observeFrom: now,
    lastTickAt: now,
    lastWallAt: wallNow,
    lastProgressAt: now,
    lastFrameAt: now,
    startTime: currentTime,
    lastTime: currentTime,
    lastQualityFrames: qualityFrames,
    hasRvfc,
    hasQuality,
    hasFrameApi: hasRvfc || hasQuality,
    hasFrame: false,
    hasTimeAdvance: false,
    recoveryStartAt: null,
    recoveryStartTime: currentTime,
    recoveryFrames: 0,
    wasHidden: isDocumentHidden(),
    triggered: false,
  };
}

function resetStallWindow(now = monotonicNow()) {
  const st = player.stallState;
  if (!st) return;
  st.observeFrom = now;
  st.lastTickAt = now;
  st.lastWallAt = Date.now();
  st.lastProgressAt = now;
  st.lastFrameAt = now;
  const currentTime = Number(st.video?.currentTime) || 0;
  st.lastTime = currentTime;
  st.recoveryStartAt = null;
  st.recoveryStartTime = currentTime;
  st.recoveryFrames = 0;
  st.sparseRecovery = null;
  const qf = readRenderedVideoFrames(st.video);
  if (qf !== null) st.lastQualityFrames = qf;
}

function handlePlaybackVisibility() {
  syncOverlayVisibility();
  const st = player.stallState;
  if (isDocumentHidden()) {
    resetRecoveredLag();
    if (st) st.wasHidden = true;
    if (probeActive) pauseVisualProbes();
    return;
  }
  syncMissedOnline();
  if (catalogWakePending) refreshDueRooms();
  if (st?.wasHidden) {
    st.wasHidden = false;
    resetStallWindow();
  }
  if (probeActive) resumeVisualProbes(monotonicNow());
  player.deferredRetry?.();
}

// 稀疏画面可能几秒才有一帧。仅在重连后用连续四段真实出帧间隔
// 验证恢复，要求媒体时间同步前进。零星补帧、音频独走或跳播都不算。
function sustainedSparsePlayback(st, gap, time) {
  const prev = st.sparseRecovery;
  if (!st.hasFrameApi || state.currentRoom?.platform !== 'douyin' || !player.flv || st.video.readyState < 3 ||
      st.video.paused || st.video.seeking || st.video.playbackRate !== 1) {
    st.sparseRecovery = null;
    return false;
  }
  // 2 秒一帧的流漏呈现一帧可产生约 4 秒间隔，另留半秒采样余量。
  if (!prev || gap <= STALL_RECOVERY_MAX_GAP_MS || gap > 4500 ||
      Math.abs((time - prev.time) * 1000 - gap) > 350) {
    const sample = st.sparseRecovery ??= {};
    sample.time = time;
    sample.intervals = 0;
    return false;
  }
  prev.time = time;
  return ++prev.intervals >= 4;
}

function markPlaybackHealthy(st, now = monotonicNow()) {
  if (!st || st.signal?.aborted) return;
  if (player.userPaused || player.needsReconnect || player.hostOffline) return;
  const frameGap = now - st.lastFrameAt;
  st.lastFrameAt = now;
  st.lastProgressAt = now;
  st.hasFrame = true;
  if (!player.awaitingHealthyPlay && !player.reconnectAttempt && !player.stallRetry) return;

  // 一帧可以解除当前停滞，但长间隔前后的帧不能拼成一段连续播放。
  const currentTime = Number(st.video.currentTime) || 0;
  if (st.recoveryStartAt === null || frameGap > STALL_RECOVERY_MAX_GAP_MS ||
      frameGap < 0 || currentTime < st.recoveryStartTime - 0.5) {
    st.recoveryStartAt = now;
    st.recoveryStartTime = currentTime;
    st.recoveryFrames = 1;
  } else {
    st.recoveryFrames += 1;
  }

  const sustained =
    st.recoveryFrames >= STALL_RECOVERY_FRAMES &&
    now - st.recoveryStartAt >= STALL_RECOVERY_MS &&
    currentTime - st.recoveryStartTime >= STALL_RECOVERY_ADVANCE_S;
  if (sustained || sustainedSparsePlayback(st, frameGap, currentTime)) {
    st.sparseRecovery = null;
    player.reconnectAttempt = 0;
    player.awaitingHealthyPlay = false;
    player.stallRetry = false;
  }
}

function triggerStallRecovery(st, reason) {
  if (!st || st.triggered || st.signal?.aborted) return;
  st.triggered = true;
  if (!st.hasFrame && tryDouyinHls()) return;
  showPlayerMessage(reason, 'error');
  reconnectLiveStream(reason, { fromStall: true });
}

function checkPlaybackStall(video, now = monotonicNow()) {
  const st = player.stallState;
  if (!st || st.triggered) return;
  if (st.signal?.aborted || st.video !== video || st.roomKey !== state.currentRoom?.key) return;

  const wallNow = Date.now();
  const tickGap = now - st.lastTickAt;
  const wallGap = wallNow - st.lastWallAt;
  if (tickGap < 0 || tickGap > STALL_SLEEP_GAP_MS || Math.abs(wallGap - tickGap) > STALL_SLEEP_GAP_MS) {
    if (isDocumentHidden()) st.wasHidden = true;
    resetRecoveredLag();
    resetStallWindow(now);
    return;
  }
  st.lastTickAt = now;
  st.lastWallAt = wallNow;

  if (isDocumentHidden()) {
    st.wasHidden = true;
    return;
  }
  if (st.wasHidden) {
    st.wasHidden = false;
    resetStallWindow(now);
    return;
  }

  if (
    $('#watchPage')?.hidden ||
    player.userPaused ||
    player.autoplayBlocked ||
    player.hostOffline ||
    isBrowserOffline() ||
    player.clearing ||
    player.resolving ||
    player.needsReconnect ||
    player.retryTimer ||
    video.seeking ||
    video.ended
  ) {
    resetStallWindow(now);
    return;
  }

  const currentTime = Number(video.currentTime) || 0;
  const timeAdvanced = currentTime > st.lastTime + 0.05;
  if (timeAdvanced) {
    st.lastTime = currentTime;
    st.lastProgressAt = now;
    if (currentTime > st.startTime + 0.2) st.hasTimeAdvance = true;
  } else if (currentTime < st.lastTime - 0.5) {
    st.lastTime = currentTime;
  }

  // 优先使用 requestVideoFrameCallback 的实际帧提交信号；
  // 仅在缺少 rVFC 时退回有效渲染帧数（totalVideoFrames - droppedVideoFrames），并处理计数器重置。
  if (!st.hasRvfc) {
    const qualityFrames = readRenderedVideoFrames(video);
    if (qualityFrames !== null) {
      if (st.lastQualityFrames !== null && qualityFrames > st.lastQualityFrames) {
        markPlaybackHealthy(st, now);
      }
      st.lastQualityFrames = qualityFrames;
    }
  }

  // 无逐帧 API 时安全降级：仅在播放时间实际推进且 readyState >= 2 时刷新健康状态
  if (!st.hasFrameApi && !video.paused && video.readyState >= 2 && (timeAdvanced || (!st.hasFrame && st.hasTimeAdvance))) {
    markPlaybackHealthy(st, now);
  }

  if (!st.hasFrame) {
    if (now - st.observeFrom >= STALL_STARTUP_GRACE_MS) {
      triggerStallRecovery(st, '未检测到视频画面，正在自动重连…');
    }
    return;
  }

  if (st.hasFrameApi && now - st.lastFrameAt >= STALL_FRAME_STUCK_MS) {
    triggerStallRecovery(st, '画面长时间未更新，正在自动重连…');
    return;
  }

  if (now - st.lastProgressAt >= STALL_FREEZE_MS) {
    triggerStallRecovery(st, '播放停滞，正在自动重连…');
  }
}

let probeActive = false;
let diagTimer;
let diagPeriodic;
let diagFrameId;
function startStallProbe() {
  stopStallProbe();
  player.diagRing = [];
  player.diagFrozenSince = 0;
  player.diagLastAt = {};
  player.diagCount = 0;
  player.diagBufferLow = 99;
  probeActive = true;
  resumeVisualProbes();
}

function resumeVisualProbes(visibleSince = 0) {
  if (diagTimer != null || isDocumentHidden()) return;
  diagTimer = setInterval(samplePlayback, DIAG_SAMPLE_MS);
  startFrameProbe(visibleSince);
  // 每 60 秒记一条「一切正常」的快照：万一用户说卡但我们没抓到事件，
  // 也能从这些快照看出缓冲是一直很薄还是偶发见底
  diagPeriodic = setInterval(() => reportEvent('periodic'), 60_000);
}

/**
 * 按帧计时：0.5 秒采样只能发现 0.5 秒以上的冻结，
 * 而「卡一下」经常只有 100~300ms（掉几帧）。requestVideoFrameCallback
 * 回调可能合并多次提交，按 presentedFrames 增量计数，回调间隔单独记录。
 */
function startFrameProbe(visibleSince = 0) {
  const video = $('#watchVideo');
  const st = { since: Date.now(), frames: 0, merged: 0, over100: 0, over200: 0, maxGap: 0, last: 0 };
  if (IS_DESKTOP && window.livehub.platform === 'darwin' && state.currentRoom?.platform === 'douyin') {
    st.early = st.late = 0;
  }
  player.frameStats = st;
  measureFrameWindow(st, playbackQualitySnapshot(video), st.since, false);
  if (!video?.requestVideoFrameCallback) return;
  const onFrame = (now, metadata) => {
    if (player.frameStats !== st) return;
    // macOS 恢复窗口后可能先交付后台已提交的旧帧。回调到达不代表
    // 画面已恢复。只用本次可见期间提交的帧建立基线和更新停帧保护。
    if (!st.last && visibleSince && Number.isFinite(metadata?.presentationTime) &&
        metadata.presentationTime < visibleSince) {
      diagFrameId = video.requestVideoFrameCallback(onFrame);
      return;
    }
    const presented = metadata?.presentedFrames;
    if (st.last) {
      const gap = now - st.last;
      // 兼容没有元数据的环境及重建视频源后的计数归零。
      const delta = presented - st.presented;
      st.frames += Number.isSafeInteger(delta) && delta > 0 ? delta : 1;
      if (Number.isSafeInteger(delta) && delta > 1) st.merged += delta - 1;
      if (gap > 100) st.over100 += 1;
      if (gap > 200) st.over200 += 1;
      if (gap > st.maxGap) st.maxGap = Math.round(gap);
    }
    if (st.early != null && player.flv && !player.stallState?.cadenceTried) observeDouyinCadence(st, metadata);
    st.presented = presented;
    st.last = now;
    const stall = player.stallState;
    if (stall && !stall.signal?.aborted && !stall.triggered) {
      markPlaybackHealthy(stall, monotonicNow());
    }
    diagFrameId = video.requestVideoFrameCallback(onFrame);
  };
  diagFrameId = video.requestVideoFrameCallback(onFrame);
}

function pauseVisualProbes() {
  clearInterval(diagTimer);
  clearInterval(diagPeriodic);
  diagTimer = null;
  diagPeriodic = null;
  const video = $('#watchVideo');
  if (diagFrameId != null && video?.cancelVideoFrameCallback) {
    try { video.cancelVideoFrameCallback(diagFrameId); } catch {}
  }
  diagFrameId = null;
  player.frameStats = null;
  player.diagRing = [];
  player.diagFrozenSince = 0;
}

function stopStallProbe() {
  probeActive = false;
  pauseVisualProbes();
  player.stallState = null;
}

function playbackQualitySnapshot(video) {
  try { return video?.getVideoPlaybackQuality?.() || {}; }
  catch { return {}; }
}

// 启动时取一次基线，其后复用半秒采样和上报快照。首个样本、计数器回退或不可用时
// 重新建立基线，避免把跨源、后台或更早时段的累计掉帧算进本段。
function measureFrameWindow(st, quality, now, report) {
  const total = quality?.totalVideoFrames;
  const dropped = quality?.droppedVideoFrames;
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(dropped) || dropped < 0 || dropped > total) {
    st.qualityBase = null;
    return null;
  }
  const base = st.qualityBase;
  const valid = base && total >= st.lastTotal && dropped >= st.lastDropped &&
    total - st.lastTotal >= dropped - st.lastDropped;
  st.lastTotal = total;
  st.lastDropped = dropped;
  if (report || !valid) st.qualityBase = { total, dropped, now };
  if (!report || !valid || now <= base.now) return null;
  return { ms: now - base.now, total: total - base.total, dropped: dropped - base.dropped };
}

// Mac 60 Hz 实测：选帧落在刷新边界时，媒体时间跨两帧，显示却只过一帧，
// 或反过来。只统计相邻提交，排除主线程合并回调和普通的长帧。
function observeDouyinCadence(st, frame) {
  const prev = st.lastFrame;
  st.lastFrame = frame;
  if (!prev || frame?.presentedFrames !== prev.presentedFrames + 1) return;
  const media = (frame.mediaTime - prev.mediaTime) * 1000;
  const display = frame.presentationTime - prev.presentationTime;
  if (media >= 30 && media <= 36 && display >= 12 && display <= 21) st.early++;
  if (display >= 29 && display <= 38 && media >= 14 && media <= 19) st.late++;
}

function checkDouyinCadence(st, video, quality, now) {
  const session = player.stallState;
  if (!session || session.cadenceTried || !st.lastFrame || !player.flv) return;
  const total = quality.totalVideoFrames;
  const dropped = quality.droppedVideoFrames;
  const last = video.buffered.length - 1;
  if (!video.muted || video.readyState < 3 || !canTrackLag(session, video) ||
      player.phase !== 'playing' || session.lag || last < 0 || video.buffered.start(last) > video.currentTime ||
      video.buffered.end(last) - video.currentTime < 1 || !Number.isSafeInteger(total) || !Number.isSafeInteger(dropped)) {
    st.cadence = null;
    st.lastFrame = null;
    return;
  }
  const base = st.cadence;
  if (base && now >= base.now && now - base.now < 3000 && total >= base.total && dropped >= base.dropped) return;
  const frames = total - base?.total;
  const lost = dropped - base?.dropped;
  const fps = frames * 1000 / (now - base?.now);
  const bad = !!base && now - base.now <= 4000 && fps >= 56 && fps <= 64 &&
    lost >= 2 && lost <= frames && st.early >= 2 && st.late >= 2;
  st.cadence = { total, dropped, now, bad };
  st.early = st.late = 0;
  if (!bad || !base.bad) return;

  // 连续两个窗口都掉帧且有相反的时间偏差，才错开约半个刷新周期。
  // 每次挂流最多一次，保持原速、原画和同一连接。
  session.cadenceTried = true;
  session.realigning = true;
  const seq = player.playSeq;
  video.pause();
  setTimeout(async () => {
    try {
      if (session !== player.stallState || session.signal.aborted || seq !== player.playSeq ||
          session.roomKey !== state.currentRoom?.key || player.userPaused || player.needsReconnect ||
          player.clearing || !video.paused || video.ended || video.error) return;
      await video.play();
    } catch {
      if (session === player.stallState && !session.signal.aborted && seq === player.playSeq &&
          !player.userPaused && video.paused) {
        player.autoplayBlocked = true;
        showPlayerMessage('请点击播放继续观看');
      }
    } finally {
      session.realigning = false;
      if (session === player.stallState && !session.signal.aborted) syncPlayUI();
    }
  }, 8);
}

function samplePlayback() {
  const video = $('#watchVideo');
  if (!video || !state.currentRoom) return;
  const ranges = video.buffered;
  const edge = ranges && ranges.length ? ranges.end(ranges.length - 1) : 0;
  const depth = edge - video.currentTime;
  if ($('#qualityPop')?.hidden === false) updateBufferInfo(ranges, video.currentTime);
  const quality = playbackQualitySnapshot(video);
  const row = {
    t: +video.currentTime.toFixed(2),
    depth: +depth.toFixed(2),
    rate: video.playbackRate,
    rs: video.readyState,
    drop: quality.droppedVideoFrames || 0,
  };

  const prev = player.diagRing[player.diagRing.length - 1];
  player.diagRing.push(row);
  if (player.diagRing.length > 60) player.diagRing.shift();   // 30 秒窗口
  if (depth >= 0 && depth < player.diagBufferLow) player.diagBufferLow = +depth.toFixed(2);
  if (depth > 3) player.diagBufferLow = 99;                   // 恢复了就重置

  const now = Date.now();
  if (player.frameStats) measureFrameWindow(player.frameStats, quality, now, false);
  if (player.frameStats?.early != null) checkDouyinCadence(player.frameStats, video, quality, now);
  // 播放头不动 = 画面停住（暂停不算）
  if (!video.paused && prev && Math.abs(row.t - prev.t) < 0.2) {
    if (!player.diagFrozenSince) player.diagFrozenSince = now;
    const frozen = now - player.diagFrozenSince;
    if (frozen >= DIAG_FREEZE_MS) {
      reportEvent('freeze', { frozeMs: frozen });
      player.diagFrozenSince = 0;   // 记一次就重置，避免停 5 秒记 10 条
    }
  } else {
    player.diagFrozenSince = 0;
  }
  checkPlaybackStall(video, monotonicNow());
}

/** 把现场状态报给本地服务，便于离线分析 */
function reportEvent(kind, extra = {}) {
  const room = state.currentRoom;
  const video = $('#watchVideo');
  if (!room || !video) return;
  // 起播瞬间必然有一次 waiting（缓冲还在建），那是正常的，不算卡顿
  if (kind === 'waiting' && video.currentTime < 3) return;
  const now = Date.now();
  // 同类型事件 4 秒内只记一条，防止抖动期刷屏
  const gap = kind === 'periodic' ? 30_000 : 4000;
  if (now - (player.diagLastAt?.[kind] || 0) < gap) return;
  if ((player.diagCount || 0) >= DIAG_MAX) return;
  player.diagLastAt = player.diagLastAt || {};
  player.diagLastAt[kind] = now;
  player.diagCount = (player.diagCount || 0) + 1;

  const ranges = video.buffered;
  const depth = ranges && ranges.length ? ranges.end(ranges.length - 1) - video.currentTime : 0;
  const quality = playbackQualitySnapshot(video);
  // 帧统计：报告后重置，得到「这一分钟里掉帧几次」的增量
  const st = player.frameStats;
  let frameStats = null;
  if (st) {
    const secs = (now - st.since) / 1000;
    frameStats = {
      secs: +secs.toFixed(0),
      frames: st.frames,
      mergedCallbacks: st.merged,
      qualityWindow: measureFrameWindow(st, quality, now, true),
      fps: secs > 0 ? +(st.frames / secs).toFixed(1) : 0,
      hitch100: st.over100,
      hitch200: st.over200,
      maxGap: st.maxGap,
    };
    st.since = now; st.frames = 0; st.merged = 0; st.over100 = 0; st.over200 = 0; st.maxGap = 0;
  }

  const payload = {
    kind,
    platform: room.platform,
    roomId: room.roomId,
    quality: player.qualities?.find((q) => String(q.id) === String(player.quality))?.name || player.quality,
    line: currentQualityStreams()[player.line]?.name || '',
    engine: player.flv ? 'flv' : player.hls ? 'hls' : 'none',
    depth: +depth.toFixed(2),
    bufferLow: player.diagBufferLow === 99 ? null : player.diagBufferLow,
    rate: video.playbackRate,
    paused: video.paused,
    dropped: quality.droppedVideoFrames || 0,
    video: { w: video.videoWidth, h: video.videoHeight, dpr: devicePixelRatio, win: `${innerWidth}x${innerHeight}` },
    speed: player.flv?.statisticsInfo?.speed ?? null,
    frames: frameStats,
    focused: document.hasFocus(),
    visible: document.visibilityState,
    ...extra,
    sample: player.diagRing.slice(-30),
  };
  fetch('/api/diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

// ---- 自动降档：卡顿优先于画质 ----
// 45 秒内出现 3 次「等数据」就认为这档码率超出网络能力，自动降一档。
// 用户的原则是「第一优先不卡」，所以不加确认，直接降并提示一次。
const STARVE_WINDOW = 45_000;
const STARVE_LIMIT = 3;
const PARTIAL_WAIT_TTL = 5 * 60_000; // 短停顿仅在同次连续观看内合并，最多保留五分钟

function onPlaybackStarved() {
  if (player.stallState) player.stallState.sparseRecovery = null;
  const video = $('#watchVideo');
  if (!state.currentRoom || !video) return;
  // 跳转自身也会触发 waiting，不计入弱网降档，也不开启下一轮追帧。
  if (video.seeking || (player.stallState?.ignoreWaitUntil || 0) > monotonicNow()) return;
  reportEvent('waiting');
  // 刚起播/切档时的 waiting 属正常，播放头还没走起来就不算
  if (video.currentTime < 5) return;
  if (player.clearing || player.needsReconnect || player.resolving || player.degrading) return;

  const st = player.stallState;
  if (st && canTrackLag(st, video) && st.depths?.length >= 3) {
    // 分散的短等待也会累积。只合并同一播放中仍有多余缓冲的部分，
    // 不把两次等待之间的正常播放时间计为损失。
    const partial = st.partialWait;
    const now = monotonicNow();
    const reserve = Math.max(4, ...st.depths);
    const carry = partial && partial.seq === player.playSeq && now - partial.at < PARTIAL_WAIT_TTL
      ? Math.min(partial.seconds, Math.max(0, reserve - partial.reserve)) : 0;
    st.partialWait = null;
    // 冻结断流前的缓冲基准，避免恢复后的积压反过来抬高基准。
    st.lag ??= {
      now, time: video.currentTime, seq: player.playSeq, carry, reserve: reserve - carry,
    };
    st.lag.playingAt = null;
    st.lag.steady = null;
  }
  const now = Date.now();
  player.starveMarks = (player.starveMarks || []).filter((t) => now - t < STARVE_WINDOW);
  // HLS 追赶直播边缘时一次断续可能连续触发多次 waiting。
  // 仍记录原始事件，只把分开的等待计入降档。
  if (state.currentRoom.platform === 'bilibili' && player.hls &&
      now - player.starveMarks.at(-1) < 3000) return;
  player.starveMarks.push(now);
  if (player.starveMarks.length < STARVE_LIMIT) return;
  player.starveMarks = [];
  degradeQuality();
}

function canTrackLag(st, video) {
  return video && video === st.video && player.flv && !player.hls && !st.signal?.aborted &&
    !st.triggered && !player.retryTimer && !player.hostOffline &&
    state.currentRoom?.key === st.roomKey && !player.clearing && !player.needsReconnect &&
    !player.resolving && !player.degrading && !player.userPaused && !player.autoplayBlocked &&
    !isDocumentHidden() && !isBrowserOffline() && !video.paused && !video.ended &&
    !video.seeking && video.playbackRate === 1;
}

function resetRecoveredLag() {
  const st = player.stallState;
  if (!st) return;
  st.lag = null;
  st.depths = null;
  st.partialWait = null;
}

function onPlaybackRecovered() {
  const st = player.stallState;
  if (st?.lag && st.lag.playingAt == null) st.lag.playingAt = monotonicNow();
}

// 复用每秒一次的缓冲采样。只追回本次等待新增的延迟，保留原有抗抖余量。
function trackRecoveredLag(video, depth) {
  const st = player.stallState;
  if (!st || !player.flv) return;
  if (!canTrackLag(st, video)) return resetRecoveredLag();
  const lag = st.lag;
  if (!lag) {
    const partial = st.partialWait;
    if (partial) {
      if (depth > partial.reserve) partial.low = 0;
      else partial.low++;
      if (partial.seq !== player.playSeq || monotonicNow() - partial.at >= PARTIAL_WAIT_TTL ||
          partial.low >= 8) st.partialWait = null;
    }
    if (depth > 0 && Number.isFinite(depth) && video.readyState >= 3) {
      const depths = st.depths ??= [];
      depths.push(depth);
      if (depths.length > 15) depths.shift();
    }
    return;
  }
  const now = monotonicNow();
  if (lag.seq !== player.playSeq || now - lag.now > 60000) return resetRecoveredLag();
  if (lag.playingAt == null) return;
  // 若又在消耗缓冲或中间有断点，先保播放。短期内再次 waiting 会重新计时。
  const time = video.currentTime;
  const lost = (now - lag.now) / 1000 - (time - lag.time) + lag.carry;
  if (video.readyState < 3 || depth <= lag.reserve || !Number.isFinite(depth) ||
      (lost >= 1.5 && depth < lag.reserve + 1.5) ||
      !video.buffered.length || video.buffered.start(video.buffered.length - 1) > time) {
    lag.steady = null;
    return;
  }
  const prev = lag.steady;
  if (!prev || now - prev.now > 2000 || depth < prev.depth - 0.75 ||
      Math.abs((now - prev.now) / 1000 - (time - prev.time)) > 0.5) {
    lag.steady = { since: now, now, time, depth };
    return;
  }
  Object.assign(prev, { now, time, depth });
  if (now - lag.playingAt < 15000 || now - prev.since < 3000) return;
  const advance = Math.min(lost, depth - lag.reserve);
  if (advance < 1.5) {
    st.lag = null;
    st.depths = [depth];
    // 记录媒体时钟的损失上限。下次等待时再用最近的缓冲样本限幅，
    // 避免恰好在分片到达前采样，把这一次的低谷永久当作上限。
    if (lost >= 0.25) {
      st.partialWait = { at: now, seq: lag.seq, seconds: lost, reserve: lag.reserve, low: 0 };
    }
    return;
  }
  resetRecoveredLag();
  if (time <= lag.time) return;
  st.ignoreWaitUntil = now + 1000;
  video.currentTime = time + advance;
  player.lastTime = video.currentTime;
}

/** 降到下一档清晰度；已经在最低档就什么都不做 */
function degradeQuality() {
  const room = state.currentRoom;
  if (!room || player.degrading || player.userPaused || player.needsReconnect || player.resolving || isBrowserOffline()) return;
  // 自动选线遇到 HLS 短分片反复断续，先试同档 FLV，不能把单条线路
  // 的故障直接当成带宽不足。沿用原偏好，切换引擎时清空等待计数。
  if (room.platform === 'bilibili' && player.hls && readRoomPrefs(room.key)?.line == null) {
    const current = player.streams[player.line];
    const backup = player.streams.findIndex(s => s.type === 'flv' && !s.unavailable &&
      s.qn != null && s.qn === current?.qn && String(s.qn) === player.quality);
    if (backup >= 0) {
      player.line = backup;
      renderQualityControls();
      showQualityHint('当前线路不稳定，已切换到同画质 FLV');
      playStream(player.streams[backup]);
      return;
    }
  }
  const list = player.qualities || [];
  const idx = list.findIndex((q) => String(q.id) === String(player.quality));
  if (idx < 0 || idx >= list.length - 1) {
    if (list.length) showQualityHint('网络持续跟不上，已经在最低清晰度了');
    return;
  }
  const next = list[idx + 1];
  player.degrading = true;
  showQualityHint(`网络跟不上，已自动切到「${next.name}」以保证不卡顿`);
  // 临时降档：不写偏好、不改用户设置，下次进来还是他自己选的清晰度
  player.quality = next.id;
  renderQualityControls();
  const task = loadWatchRoom(room, { quality: next.id });
  player.degradeTask = task;
  task.finally(() => {
    if (player.degradeTask !== task) return;
    player.degradeTask = null;
    // 给新档位一段稳定期，避免网络抖动时一路降到最低
    player.degradeTimer = setTimeout(() => { player.degrading = false; }, 20_000);
  });
}

/**
 * 分片流结束（或播放位置往回跳）时重新取流。
 * 以前是直接切到内嵌官方页——但那等于放弃原生播放器；
 * 实测虎牙每段约 127s，重连一次只要 1~2 秒，比倒退两分钟强得多。
 */
async function reconnectLiveStream(reason, { force = false, fromRetry = false, fromStall = false } = {}) {
  const room = state.currentRoom;
  if (!room || $('#watchPage')?.hidden || player.userPaused || player.hostOffline) return;
  if (isBrowserOffline()) return handleNetworkOffline();
  // 已有解析/重连请求在途，禁止并行堆积
  if (player.resolving || (player.manualRetryRequired && !force)) return;
  if (fromStall) player.stallRetry = true;
  else if (force) player.stallRetry = false;
  if (!force && !fromRetry) {
    if (player.retryTimer || player.deferredRetry) return;
    const elapsed = Date.now() - lastReconnectAt;
    const minDelay = lastReconnectAt && elapsed < RECONNECT_THROTTLE_MS ? RECONNECT_THROTTLE_MS - elapsed : 0;
    if (player.awaitingHealthyPlay || player.reconnectAttempt > 0 || minDelay > 0) {
      scheduleReconnectRetry(reason, { minDelay, fromStall });
      return;
    }
  }
  lastReconnectAt = Date.now();
  player.awaitingHealthyPlay = true;

  player.shortStreams = (player.shortStreams || 0) + 1;
  if (player.shortStreams >= 4) player.shortStreams = 0;

  showQualityHint(reason || '正在重新连接直播流…');
  return loadWatchRoom(room, { fresh: true, quality: player.quality || undefined, isReconnect: true });
}

function handleFiniteStream(duration, note) {
  const room = state.currentRoom;
  if (!room || player.userPaused) return;

  // 连续短片段稍后重试，避免短时间内密集取流
  if (duration && duration < 90 && IS_DESKTOP) {
    player.shortStreams = 4;
  }
  if (player.shortStreams >= 4) {
    updateText($('#playerStatus'), '线路不稳定');
    showQualityHint(
      `${note || `这条线路一次只下发 ${Math.round(duration)} 秒`}，正在自动重连…`,
    );
    player.shortStreams = 0;
    scheduleReconnectRetry('线路不稳定，正在重新连接…', { delay: 900 });
    return;
  }
  reconnectLiveStream(`线路分片结束（${Math.round(duration)}s），正在重新连接…`);
}

function stopPlayWatchdog() {
  clearInterval(player.watchdog);
  player.watchdog = null;
}

// 目录页不加载播放器。同一格式的预读、播放和切台共用一个本地脚本加载任务。
const engineScripts = new Map();
function loadEngine(type) {
  if (engineScripts.has(type)) return engineScripts.get(type);
  const task = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.fetchPriority = 'high';
    script.src = type === 'hls' ? '/vendor/hls.js/hls.min.js' : '/vendor/mpegts.js/mpegts.js';
    script.onload = resolve;
    script.onerror = () => {
      engineScripts.delete(type);
      script.remove();
      reject(new Error('播放器组件加载失败，请点击重连'));
    };
    document.head.append(script);
  });
  engineScripts.set(type, task);
  return task;
}

async function playStream(stream) {
  if (!stream || player.manualRetryRequired || player.hostOffline || player.resolving) return;
  if (player.userPaused) {
    player.phase = 'interrupted';
    clearPlayerEngine();
    return;
  }
  if (isBrowserOffline()) return handleNetworkOffline();
  player.phase = 'starting';
  clearOfflineTimer();
  clearPlayerEngine();
  const video = $('#watchVideo');
  // 首次进入静音（避免突然出声）；用户自己调过之后就尊重他的选择，重连不再强制静音
  if (!player.soundUserSet) video.muted = true;
  syncSoundUI();
  showPlayerMessage('正在连接直播流…');
  player.engineEvents = new AbortController();
  const { signal } = player.engineEvents;
  try {
    if (stream.type === 'flv' || stream.type === 'hls') await loadEngine(stream.type);
    if (signal.aborted) return;
    attachStream(stream, video, signal);
  } catch (err) {
    if (signal.aborted || tryDouyinHls()) return;
    clearFirstFrameSession();
    clearPlayerEngine();
    player.phase = 'manual';
    showPlayerMessage(err.message || '播放器初始化失败', 'error');
  }
}

// mpegts.js 的默认加载器在 Chrome 缓冲期间要等下一包才取消读取。
// 直播停流时可能永远没有下一包，因此让本地 FLV 代理请求直接跟随引擎退出。
function flvLoaderFor(engineSignal, onProcessingError) {
  const { BaseLoader, LoaderStatus, LoaderErrors } = mpegts;
  return class LiveFlvLoader extends BaseLoader {
    constructor(seekHandler) {
      super('live-flv');
      this.seekHandler = seekHandler;
      this._needStash = true;
    }
    abort() {
      this.controller?.abort();
    }
    destroy() {
      this.abort();
      super.destroy();
    }
    async open(source, range) {
      this.abort();
      if (engineSignal.aborted) return;
      const controller = this.controller = new AbortController();
      const { signal } = controller;
      const cancel = () => controller.abort();
      engineSignal.addEventListener('abort', cancel, { once: true });
      this._status = LoaderStatus.kConnecting;
      let reader;
      let processing = false;
      try {
        const { url, headers } = this.seekHandler.getConfig(source.url, range);
        const res = await fetch(url, { headers, signal, priority: 'high' });
        if (signal.aborted) return;
        if (!res.ok || !res.body) {
          controller.abort();
          this._status = LoaderStatus.kError;
          this.onError?.(LoaderErrors.HTTP_STATUS_CODE_INVALID, { code: res.status, msg: res.statusText });
          return;
        }
        const length = Number(res.headers.get('content-length'));
        processing = true;
        if (length > 0) this.onContentLengthKnown?.(length);
        reader = res.body.getReader();
        let received = 0;
        while (!signal.aborted) {
          processing = false;
          const { value, done } = await reader.read();
          if (signal.aborted) return;
          processing = true;
          if (done) {
            if (received < length) {
              this._status = LoaderStatus.kError;
              this.onError?.(LoaderErrors.EARLY_EOF, { code: -1, msg: 'FLV 流提前结束' });
            } else {
              this._status = LoaderStatus.kComplete;
              this.onComplete?.(range.from, range.from + received - 1);
            }
            return;
          }
          this._status = LoaderStatus.kBuffering;
          const start = range.from + received;
          received += value.byteLength;
          const chunk = value.byteLength === value.buffer.byteLength ? value.buffer : value.slice().buffer;
          this.onDataArrival?.(chunk, start, received);
        }
      } catch (error) {
        if (signal.aborted) return;
        controller.abort();
        this._status = LoaderStatus.kError;
        // mpegts 的 onDataArrival / onComplete 会同步解封装和重封装。
        // 若将处理异常交回 onError，IOController 会再次分发同一份出错的暂存数据。
        if (processing) return onProcessingError();
        this.onError?.(LoaderErrors.EXCEPTION, { code: -1, msg: error.message });
      } finally {
        reader?.releaseLock();
        engineSignal.removeEventListener('abort', cancel);
      }
    }
  };
}

// 虎牙、B 站、抖音桌面端 FLV 静音起播先等可播，再对齐窗口刷新。遮挡或未收到
// canplay 时仍按有界等待启动，避免在后台依赖 rAF。
function alignDesktopFlvStart(video, signal, ready) {
  if (!IS_DESKTOP || !['huya', 'bilibili', 'douyin'].includes(state.currentRoom?.platform) || !video.muted ||
      isDocumentHidden() || typeof cancelAnimationFrame !== 'function') return ready;

  const autoplay = video.autoplay;
  let frame, timer, done = false;
  video.autoplay = false;
  function cleanup() {
    done = true;
    if (frame != null) cancelAnimationFrame(frame);
    clearTimeout(timer);
    video.removeEventListener('canplay', schedule);
  }
  function start() {
    if (done || signal.aborted) return;
    cleanup();
    ready();
  }
  function schedule() {
    if (done || frame != null) return;
    if (isDocumentHidden() || !video.muted || !video.paused) return start();
    clearTimeout(timer);
    timer = setTimeout(start, 50);
    frame = requestAnimationFrame(start);
  }
  signal.addEventListener('abort', () => {
    cleanup();
    video.autoplay = autoplay;
  }, { once: true });
  video.addEventListener('canplay', schedule, { once: true });
  return () => {
    if (done || timer != null) return;
    if (video.readyState >= 3) schedule();
    else timer = setTimeout(start, 500);
  };
}

// B 站 HLS 常用 1 秒分片。首片刚可播时给下一片留少量余量，
// 只计算播放头所在的连续缓冲，不跨越时间轴缺口。
function startHlsPlayback(hls, video, signal, ready) {
  if (!IS_DESKTOP || state.currentRoom?.platform !== 'bilibili') {
    hls.on(Hls.Events.MANIFEST_PARSED, ready);
    return;
  }
  const autoplay = video.autoplay;
  video.autoplay = false;
  let timer;
  function cleanup() {
    clearTimeout(timer);
    hls.off(Hls.Events.FRAG_BUFFERED, check);
    video.removeEventListener('canplay', check);
    video.removeEventListener('play', cleanup);
  }
  function start() {
    cleanup();
    if (!signal.aborted && video.paused) ready();
  }
  function check() {
    if (signal.aborted || !video.paused) return;
    const ranges = video.buffered;
    const time = video.currentTime;
    for (let i = 0; i < ranges.length; i++) {
      // fMP4 首段音视频起点可能差数十毫秒，暂停时播放头仍为零。
      const startAt = ranges.start(i);
      if (startAt > time && !(i === 0 && time === 0 && startAt <= 0.1)) break;
      if (ranges.end(i) - Math.max(startAt, time) >= 1.5) return start();
    }
    timer ??= setTimeout(start, 750);
  }
  signal.addEventListener('abort', () => {
    cleanup();
    video.autoplay = autoplay;
  }, { once: true });
  video.addEventListener('play', cleanup, { once: true });
  video.addEventListener('canplay', check);
  hls.on(Hls.Events.FRAG_BUFFERED, check);
}

function attachStream(stream, video, signal) {
  const ready = () => {
    if (signal.aborted || player.userPaused || player.needsReconnect) return;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (signal.aborted || player.userPaused) return;
        if (err?.name === 'NotAllowedError') {
          player.autoplayBlocked = true;
          showPlayerMessage('浏览器阻止了自动播放，请点击播放');
        }
      });
    }
    updateText($('#playerStatus'), '正在播放');
    $('#playerMessage').classList.add('is-hidden');
    syncPlayUI();
    bumpPlayerBar();
    startPlayWatchdog();
  };
  video.addEventListener('playing', () => {
    if (signal.aborted || player.userPaused || player.needsReconnect) return;
    player.phase = 'playing';
    if (Date.now() < player.networkRecoveryUntil && danmaku.lastStatus?.state === 'reconnecting' &&
        state.currentRoom?.key === danmaku.roomKey) {
      window.livehub?.danmaku?.recoverChat?.(state.currentRoom.platform, state.currentRoom.roomId);
    }
    player.networkRecoveryUntil = 0;
    player.recoveryWakeUsed = false;
    player.playedInRoom = true;
    player.autoplayBlocked = false;
    const hasFrameApi = Boolean(player.stallState?.hasFrameApi);
    if (!hasFrameApi && !player.stallRetry && video.readyState >= 2) {
      player.reconnectAttempt = 0;
      player.awaitingHealthyPlay = false;
    }
    ready();
  }, { once: true, signal });

  if (stream.type === 'hls') {
    if (window.Hls && Hls.isSupported()) {
      const hls = new Hls({
        // Electron 渲染进程里 hls.js 的 blob worker 建不起来，会静默卡在 readyState 0，
        // 桌面端直接在主线程 demux（1080p 直播足够用）
        enableWorker: !IS_DESKTOP,
        lowLatencyMode: false,
        // 抖音大分片可边接收边解封装，保留原直播缓冲目标。
        progressive: state.currentRoom?.platform === 'douyin',
        // 直播以「不卡」为第一优先，延迟稳定即可：留 5 个分片的缓冲（约 15-20s），
        // 网络抖一下也不会把 buffer 吃干净。原来的 3 个分片贴着边缘播，一波动就顿。
        liveSyncDurationCount: 5,
        // 允许延迟在 5~12 个分片之间浮动，别因为稍微落后就强行跳回直播点
        liveMaxLatencyDurationCount: 12,
        // 按分片清理已播视频，避免长时间直播持续积累历史缓冲。
        backBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
      });
      player.hls = hls;
      startHlsPlayback(hls, video, signal, ready);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (signal.aborted || player.userPaused) return;
        if (!data?.fatal) return void console.warn('[hls]', data?.details, data?.reason || '');
        // 抖音这类流的地址有效期有限，播久了会 manifest/分片失败；
        // 直接重新解析取一份新地址，比让用户手动点「重连」强
        console.warn('[hls] 致命错误，尝试自动重连:', data?.details);
        showPlayerMessage('直播流中断，正在自动重连…', 'error');
        reconnectLiveStream('直播流中断，正在自动重连…');
      });
      hls.loadSource(stream.url);
      hls.attachMedia(video);
      armFirstFrameProbe(stream, video, signal);
      armStallMonitor(video, signal);
    } else {
      video.src = stream.url;
      video.addEventListener('loadedmetadata', ready, { once: true, signal });
      video.addEventListener('error', () => {
        if (signal.aborted || player.userPaused) return;
        showPlayerMessage('浏览器无法播放此 HLS 线路', 'error');
      }, { once: true, signal });
      armFirstFrameProbe(stream, video, signal);
      armStallMonitor(video, signal);
    }
  } else if (stream.type === 'flv' && window.mpegts && mpegts.isSupported()) {
    const flv = mpegts.createPlayer({ type: 'flv', isLive: true, url: stream.url }, {
      customLoader: flvLoaderFor(signal, () => {
        if (signal.aborted || player.userPaused) return;
        if (tryDouyinHls()) return;
        console.warn('[flv] 媒体数据处理失败，尝试自动重连');
        showPlayerMessage('FLV 数据处理异常，正在自动重连…', 'error');
        reconnectLiveStream('FLV 数据处理异常，正在自动重连…');
      }),
      // 注：mpegts 的 worker 在 Electron 渲染进程里同样建不起来（实测开了直接起播失败），
      // demux 只能留在主线程，所以高码率流的性能上限要靠在清晰度上让一步
      //
      // 重新打开 stash buffer：之前为了让延迟不累积把它关了，结果是数据直通 MSE，
      // 主线程一忙就供不上，画面「停住等一会儿再跳」。
      // 开回来让 mpegts 自己攒一段再喂，平稳得多；多出来的延迟用户已明确可接受。
      enableStashBuffer: true,
      // 保持现有 3–6 KiB 初始阈值，避免人为增加首帧等待。
      stashInitialSize: STASH_BYTES_BY_PLATFORM[state.currentRoom?.platform] || 3072,
      lazyLoad: false,
      autoCleanupSourceBuffer: true,
      // 高码率 FLV 的默认历史为 120～180 秒。只清播放头后方，不动前向抗抖缓冲。
      ...(['bilibili', 'douyin'].includes(state.currentRoom?.platform) ? {
        autoCleanupMaxBackwardDuration: 45,
        autoCleanupMinBackwardDuration: 30,
      } : {}),
      // 直接关掉 mpegts 自带的追帧：实测它不管把 maxLatency/minRemain 配成多少，
      // 都会把延迟压到 0~3 秒，缓冲薄得没有抗抖动空间，网络一抖就顿。
      // 直播第一优先是「不卡」，延迟稳定即可 —— 交给缓冲自然增长，
      // 只有真的跑偏（落后直播点 60 秒）才由看门狗兜一次。
      liveBufferLatencyChasing: false,
    });
    player.flv = flv;
    flv.on(mpegts.Events.MEDIA_INFO, alignDesktopFlvStart(video, signal, ready));
    flv.on(mpegts.Events.ERROR, (errorType, errorDetail) => {
      if (signal.aborted || player.userPaused) return;
      if (tryDouyinHls()) return;
      const networkType = mpegts.ErrorTypes?.NETWORK_ERROR || 'NetworkError';
      if (errorType !== networkType) {
        console.warn('[flv] 播放错误:', errorType, errorDetail);
        showPlayerMessage('FLV 线路异常，请点击「重连」', 'error');
        return;
      }
      console.warn('[flv] 网络错误，尝试自动重连:', errorDetail);
      showPlayerMessage('FLV 线路中断，正在自动重连…', 'error');
      reconnectLiveStream('FLV 线路中断，正在自动重连…');
    });
    flv.attachMediaElement(video);
    flv.load();
    armFirstFrameProbe(stream, video, signal);
    armStallMonitor(video, signal);
  } else {
    if (tryDouyinHls()) return;
    player.stallState = null;
    clearFirstFrameSession();
    showPlayerMessage('当前浏览器不支持平台返回的播放格式', 'error');
  }
}

function setDanmakuOverlay(enabled) {
  player.overlay = enabled;
  $('#danmakuOverlay').classList.toggle('is-visible', enabled);
  $('#toggleOverlay').setAttribute('aria-pressed', String(enabled));
  $('#toggleOverlay').title = enabled ? '关闭悬浮弹幕 (D)' : '开启悬浮弹幕 (D)';
  if (!enabled) clearDanmakuOverlay();
}

/* ---------------- 控制条弹出层 ---------------- */

/** 同时只允许一个弹出层展开 */
function closePlayerPopovers(exceptId) {
  for (const menu of document.querySelectorAll('.player-menu.is-open')) {
    if (exceptId && menu.id === exceptId) continue;
    menu.classList.remove('is-open');
    const pop = menu.querySelector('.player-pop');
    if (pop) pop.hidden = true;
    const trigger = menu.querySelector('[aria-haspopup]');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }
}

function togglePlayerPopover(menuId) {
  const menu = document.getElementById(menuId);
  if (!menu) return;
  const opening = !menu.classList.contains('is-open');
  closePlayerPopovers(menuId);
  menu.classList.toggle('is-open', opening);
  const pop = menu.querySelector('.player-pop');
  if (pop) pop.hidden = !opening;
  if (opening && menuId === 'qualityMenu') {
    const video = $('#watchVideo');
    updateBufferInfo(video.buffered, video.currentTime);
  }
  const trigger = menu.querySelector('[aria-haspopup]');
  if (trigger) trigger.setAttribute('aria-expanded', String(opening));
}

/* ---------------- 全屏 ----------------
 * 全屏的目标必须是 .watch-player 这个容器，不能是 <video> 元素本身：
 * 元素全屏时只有它自己进入浏览器的 top layer，兄弟节点（弹幕浮层）渲染不出来。
 * 所以自己的按钮直接全屏容器；同时兜住「用户点了原生控制条的全屏按钮」这种情况。
 */
// macOS 退出 HTML 全屏时先恢复页面，再恢复窗口。保持底层目录和播放器列
// 的原始布局，避免用全屏宽高排一帧窗口布局。顶层播放器仍按视口尺寸显示。
let restoreWindowLayout = null;
function holdWindowLayout() {
  if (window.livehub?.platform !== 'darwin') return;
  restoreWindowLayout?.(true);
  const shell = $('.hub-shell');
  if (!shell) return;
  const w = window.innerWidth, h = window.innerHeight;
  shell.style.width = w + 'px';
  shell.style.height = h + 'px';
  let timer;
  // 退出时可能先收到一串中间尺寸。等窗口真正还原后再解除底层布局。
  const restored = () => window.innerWidth === w && window.innerHeight === h;
  const onResize = () => { if (restored()) release(); };
  const release = () => {
    window.removeEventListener('resize', onResize);
    clearTimeout(timer);
    shell.style.width = '';
    shell.style.height = '';
    restoreWindowLayout = null;
  };
  restoreWindowLayout = (force = false) => {
    if (force || restored()) return release();
    window.addEventListener('resize', onResize);
    clearTimeout(timer);
    timer = setTimeout(release, 800);
  };
}

function enterFullscreen() {
  const stage = $('#watchPlayer');
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
    return;
  }
  if (!stage.requestFullscreen) return;
  holdWindowLayout();
  stage.requestFullscreen().catch(() => {
    restoreWindowLayout?.(true);
    // 桌面端仅请求一次。切换到 video 再重进容器会连续触发三次全屏变化。
    if (window.livehub?.isDesktop) {
      if (!document.fullscreenElement) toast('暂时无法全屏，请重试');
      return;
    }
    // 浏览器可退回原生视频全屏。
    $('#watchVideo').requestFullscreen?.().catch(() => {});
  });
}

function syncFullscreenButton() {
  const button = $('#toggleFullscreen');
  const stage = $('#watchPlayer');
  const active = document.fullscreenElement && document.fullscreenElement === stage;
  const label = active ? '退出全屏' : '全屏';
  button.title = label + ' (F)';
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', String(!!active));
}

/**
 * 原生控制条的全屏按钮会把 <video> 自己送进全屏。发现这种情况就退出来，
 * 换成容器全屏，弹幕浮层才能继续可见。会有一帧闪烁，但换来浮层不丢。
 */
function hijackVideoFullscreen() {
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) restoreWindowLayout?.();
    syncPlayerAspect();
    const video = $('#watchVideo');
    const stage = $('#watchPlayer');
    if (document.fullscreenElement === video && stage) {
      document
        .exitFullscreen()
        .then(() => stage.requestFullscreen())
        .catch(() => {
          /* 没有用户手势时可能被拒，那就保持视频全屏，只是没有浮层 */
        });
    }
    syncFullscreenButton();
  });
}

/* ---------------- 自定义播放控制条 ---------------- */

/** 静音按钮和音量滑块要保持同步，两边都能改 */
function syncSoundUI() {
  const video = $('#watchVideo');
  const silent = video.muted || video.volume === 0;
  // 图标是两套并存，靠控制条上的状态类切换；可读文案放 title/aria
  $('#playerBar').classList.toggle('is-muted', silent);
  $('#toggleSound').title = silent ? '开启声音 (M)' : '静音 (M)';
  $('#toggleSound').setAttribute('aria-label', silent ? '开启声音' : '静音');
  $('#volumeRange').value = String(video.muted ? 0 : video.volume);
  const percent = Math.round(Number($('#volumeRange').value) * 100) + '%';
  $('#volumeValue').textContent = percent;
  $('#volumeRange').ariaValueText = percent;
  paintRange($('#volumeRange'));
}

// 切换媒体后按新视频尺寸重新计算显示模式。
function resetPlayerSize() {
  const stage = $('#watchPlayer');
  if (!stage) return;
  stage.style.maxWidth = '';
  stage.style.aspectRatio = '';
  syncPlayerAspect();
}

function syncPlayerAspect() {
  const video = $('#watchVideo');
  const stage = $('#watchPlayer');
  if (!stage || !video) return;
  const { videoWidth: w, videoHeight: h } = video;
  const ratio = w && h ? Math.min(Math.max(w / h, 0.5), 2.8) : 16 / 9;
  const height = stage.parentElement?.clientHeight;
  const portrait = w > 0 && h > w;
  stage.classList.toggle('is-portrait', portrait);
  // 弹幕使用未经布局限幅的原始比例。容器变化时由 CSS 同步实际画面边界。
  stage.style.setProperty('--source-ratio', String(w && h ? w / h : 16 / 9));
  if (portrait) {
    stage.style.maxWidth = '';
    stage.style.aspectRatio = '';
    stage.classList.toggle('is-fill', shouldFill(fitMode, w / h, stage.clientWidth / stage.clientHeight));
    return;
  }
  // 按未裁切前的容器计算，避免铺满后反过来改变判定依据。
  const target = document.fullscreenElement === stage ? window.innerWidth / window.innerHeight :
    window.innerWidth > 900 ? stage.parentElement?.clientWidth / height : 16 / 9;
  stage.classList.toggle('is-fill', shouldFill(fitMode, w / h, target));
  // 窄屏列高度由内容撑起，不能再用它限制宽度，否则旋转后播放器无法放大。
  const limit = height && window.innerWidth > 900 ? Math.round(height * ratio) + 'px' : '';
  if (stage.style.maxWidth !== limit) stage.style.maxWidth = limit;
  const aspect = w && h ? (ratio === w / h ? w + ' / ' + h : String(ratio)) : '';
  if (stage.style.aspectRatio !== aspect) stage.style.aspectRatio = aspect;
}

// 主动暂停和拆流都会触发 pause。只有前者应覆盖房间的连接状态。
function bindPlaybackIndicators() {
  const video = $('#watchVideo');
  for (const event of ['playing', 'pause', 'waiting', 'emptied', 'ended']) {
    video.addEventListener(event, () => {
      if (event === 'pause' && player.stallState?.realigning) return;
      const playing = event === 'playing' && !!state.currentRoom && !video.paused &&
        !player.userPaused && !player.networkOffline;
      $('#roster').classList.toggle('playing', playing);
      if (playing) {
        updateText($('#watchLiveState'), '正在直播');
        updateText($('#playerStatus'), '正在播放');
      } else if (event === 'pause' && state.currentRoom && player.userPaused && !player.networkOffline) {
        updateText($('#watchLiveState'), '已暂停');
        updateText($('#playerStatus'), '已暂停');
      }
    });
  }
}

/** 播放/暂停图标跟着实际状态走 */
function syncPlayUI() {
  const paused = $('#watchVideo').paused;
  $('#playerBar').classList.toggle('is-paused', paused);
  $('#togglePlay').title = paused ? '播放 (空格)' : '暂停 (空格)';
  $('#togglePlay').setAttribute('aria-label', paused ? '播放' : '暂停');
  // 状态圆点：播放中转成主题绿，停住时是琥珀色（之前这个类一直没人加，圆点不变色）
  $('#playerBar').querySelector('.player-live-state')?.classList.toggle('is-playing', !paused);
}

let idleTimer;
/** 鼠标停下 2.6 秒后控制条隐身，别长期压着画面 */
function bumpPlayerBar() {
  if (!state.currentRoom) return;
  const stage = $('#watchPlayer');
  if (!stage) return;
  stage.classList.remove('is-idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const video = $('#watchVideo');
    // 暂停时不隐身（否则用户摸不到按钮）；触屏设备也不隐身（没有 hover，唤不回来）
    if (window.matchMedia?.('(hover: hover)').matches === false) return;
    if (video && !video.paused && !video.ended) stage.classList.add('is-idle');
  }, 2600);
}

function setupPlayerBarAutoHide() {
  const stage = $('#watchPlayer');
  if (!stage) return;
  stage.addEventListener('pointermove', event => {
    if (event.pointerType !== 'touch') bumpPlayerBar();
  });
  stage.addEventListener('click', event => {
    if (event.pointerType !== 'touch' || event.target.closest('.player-bar') ||
        stage.querySelector('.is-open') || $('#watchVideo').paused) return;
    stage.classList.toggle('is-idle');
  });
  stage.addEventListener('pointerleave', event => {
    if (event.pointerType === 'touch') return;
    if (!$('#watchVideo').paused) stage.classList.add('is-idle');
  });
  bumpPlayerBar();
}

// 只显示当前播放点所在的连续缓冲区，不把分片间隙算进去。
function updateBufferInfo(ranges, time) {
  const node = $('#bufferInfo');
  let depth = NaN;
  for (let i = (ranges?.length || 0) - 1; i >= 0; i--) {
    if (ranges.start(i) > time) continue;
    depth = ranges.end(i) - time;
    break;
  }
  node.hidden = !Number.isFinite(depth) || depth < 0;
  if (!node.hidden) {
    const text = `已缓冲 ${depth.toFixed(1)} 秒`;
    if (node.textContent !== text) node.textContent = text;
  }
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  if (node.classList.contains?.('is-visible') && node.textContent !== message) window.hubMotion?.feedback(node);
  node.textContent = message;
  node.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-visible'), 2600);
}

/**
 * 应用内确认弹窗，替代突兀的 window.confirm。
 * 返回 Promise<boolean>：点确认 true，取消 / Esc / 点遮罩 false。
 */
function confirmDialog({ title = '确认操作', text = '', confirmText = '确认' } = {}) {
  const overlay = $('#confirmModal');
  if (!overlay || !overlay.hidden) return Promise.resolve(false);
  $('#modalTitle').textContent = title;
  $('#modalText').textContent = text;
  $('#modalConfirm').textContent = confirmText;
  const previousFocus = document.activeElement;
  overlay.hidden = false;
  const shell = $('.hub-shell');
  const accounts = $('#accountMask');
  const wasInert = shell.inert;
  shell.inert = accounts.inert = true;
  $('#modalCancel').focus();

  return new Promise((resolve) => {
    const close = (result) => {
      overlay.hidden = true;
      overlay.onclick = $('#modalConfirm').onclick = $('#modalCancel').onclick = null;
      accounts.inert = false;
      shell.inert = wasInert;
      previousFocus?.focus?.({ preventScroll: true });
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };
    const onKey = (event) => { if (event.key === 'Escape' && !event.isComposing) close(false); };
    document.addEventListener('keydown', onKey);
    $('#modalConfirm').onclick = () => close(true);
    $('#modalCancel').onclick = () => close(false);
    overlay.onclick = (event) => { if (event.target === overlay) close(false); };
  });
}

/* ---------------- 平台账号 ---------------- */

let accountRequest = 0;
async function loadAccounts() {
  const request = ++accountRequest;
  const refresh = $('#refreshAccounts');
  refresh.disabled = true;
  try {
    const accounts = await api('/api/accounts');
    if (!Array.isArray(accounts)) throw new Error('账号列表格式异常');
    if (request !== accountRequest) return false;
    state.accounts = accounts;
    $('#accountFootNote').textContent = '登录信息仅保存在本机。';
    renderAccountEntry();
    if (!$('#accountMask').hidden) renderAccountList();
    // 账号变了，弹幕输入框的可用性也要跟着变（登录/登出都会影响能否发送）
    if (state.currentRoom && danmaku.lastStatus) applySendCapability(state.currentRoom, danmaku.lastStatus);
    return true;
  } catch {
    if (request === accountRequest) $('#accountFootNote').textContent = '账号状态更新失败，请重新检测。';
    return false;
  } finally {
    if (request === accountRequest) refresh.disabled = false;
  }
}

// 平台明确拒绝旧登录态后，账号列表不能只凭本地 Cookie 仍存在就显示已登录。
function setDouyuLoginExpired(expired) {
  if (state.douyuLoginExpired === expired) return;
  state.douyuLoginExpired = expired;
  renderAccountEntry();
  if (!$('#accountMask').hidden) renderAccountList();
}

function renderAccountEntry() {
  const logged = state.accounts.filter(account => account.loggedIn &&
    !(account.platform === 'douyu' && state.douyuLoginExpired));
  const dot = $('#accountDot');
  dot?.classList.toggle('is-on', logged.length > 0);
  dot?.classList.toggle('is-empty', logged.length === 0);
  const label = $('#accountLabel');
  const count = $('#accountCount');
  const pill = $('#openAccounts');
  if (label) label.textContent = '平台账号';
  updateText(count, logged.length ? `· ${logged.length}` : '· 未登录');
  if (pill) {
    pill.title = logged.length
      ? `${logged.map((account) => account.name).join(' · ')}（点击管理）`
      : '还没有登录平台账号，点击登录后可解锁原画与弹幕';
  }
}

function renderAccountList() {
  const list = $('#accountList');
  list.innerHTML = state.accounts
    .map((account) => {
      const expired = account.platform === 'douyu' && state.douyuLoginExpired;
      const status = expired ? '登录已过期，请重新登录' : account.loggedIn
        ? `${account.nickname ? escapeHTML(account.nickname) : '已登录'}${
            account.cookieCount ? ` · ${account.cookieCount} 项 Cookie` : ''
          }`
        : '未登录 · 原画与部分弹幕受限';
      // 已登录也给一个「重登」入口：登录态过期时不用先退出再来一次
      const action = account.loggedIn
        ? `<button type="button" data-login="${account.platform}" data-relogin="1" title="登录态过期时可重新扫码">重登</button>
           <button type="button" class="danger" data-logout="${account.platform}">退出</button>`
        : `<button type="button" class="primary" data-login="${account.platform}">登录</button>`;
      return `
        <div class="account-card ${account.loggedIn && !expired ? 'is-on' : ''}">
          <span class="account-badge" style="background:${account.color || '#8b90a0'}">${escapeHTML(
            account.name.slice(0, 1),
          )}</span>
          <div class="account-body">
            <b>${escapeHTML(account.name)}</b>
            <small>${status}</small>
          </div>
          <div class="account-actions">${action}</div>
        </div>`;
    })
    .join('');
}

function openAccounts() {
  $('#accountMask').hidden = false;
  $('.hub-shell').inert = true;
  $('#closeAccounts').focus({ preventScroll: true });
  renderAccountList();
  loadAccounts();
}

function closeAccounts() {
  $('#accountMask').hidden = true;
  $('.hub-shell').inert = false;
  $('#openAccounts').focus({ preventScroll: true });
}

async function accountChanged(platform) {
  if (platform === 'douyu') setDouyuLoginExpired(false);
  if (state.currentRoom?.platform === platform && !$('#watchPage').hidden) {
    stopDanmaku();
    startDanmaku(state.currentRoom);
    loadWatchRoom(state.currentRoom, { quality: player.quality, fresh: true });
  }
  await loadAccounts();
}

async function loginPlatform(platform, options = {}) {
  const account = state.accounts.find((item) => item.platform === platform);

  // 桌面端：开一个平台登录窗口，登录完成会自动把 cookie 同步过来
  if (window.livehub?.login) {
    try {
      const result = await window.livehub.login(platform, options);
      if (!result?.ok) return toast(result?.error || '无法打开登录窗口');
      if (options.reload) toast(`已重新打开${account?.name || platform}登录窗口`);
    } catch (error) {
      return toast(error.message || '登录窗口打开失败');
    }
    return;
  }

  // 浏览器模式没有 Electron 会话，只能手动粘 Cookie
  const cookie = window.prompt(
    `浏览器模式打不开平台登录窗口。\n请先在浏览器登录 ${account?.name || platform}，` +
      `再从开发者工具（Application → Cookies）复制整份 Cookie 粘贴到这里：`,
  );
  if (!cookie) return;
  try {
    await api(`/api/accounts/${encodeURIComponent(platform)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie }),
    });
    toast('账号已保存');
    await accountChanged(platform);
  } catch (error) {
    toast(error.message);
  }
}

async function logoutPlatform(platform) {
  try {
    if (window.livehub?.logout) await window.livehub.logout(platform);
    else await api(`/api/accounts/${encodeURIComponent(platform)}`, { method: 'DELETE' });
    toast('已退出该平台账号');
    if (!window.livehub?.logout) await accountChanged(platform);
  } catch (error) {
    toast(error.message);
  }
}

async function addRoom(input) {
  if (state.adding) return;
  state.adding = true;
  $('#addError').textContent = '';
  $('#addInput').readOnly = true;
  $('#addForm button').disabled = true;
  try {
    const room = await api('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input }),
    });
    const index = state.rooms.findIndex((item) => item.key === room.key);
    if (index === -1) state.rooms.push(room);
    else state.rooms[index] = room;
    // 导入后返回完整目录，避免先前的查询条件隐藏新房间。
    resetFilters();
    $('#addInput').value = '';
    $('#importDialog').close?.();
    render();
    if (room.pending || missingProfile(room)) {
      toast(room.added ? '房间已保存，资料待更新' : '房间已存在，资料暂未更新');
    } else {
      toast(room.added ? '已导入主播' : '房间已存在，已刷新资料');
    }
  } catch (error) {
    $('#addError').textContent = error.message;
  } finally {
    state.adding = false;
    $('#addInput').readOnly = false;
    $('#addForm button').disabled = false;
  }
}

function matchesRoom(room, query) {
  return !query || [creatorName(room), roomName(room), room.area, room.roomId, platform(room.platform).name]
    .join(' ').toLocaleLowerCase().includes(query);
}

function setDrawer(open) {
  $('.hub-shell').classList.toggle('drawer-open', open);
  $('#catalog').inert = $('#watchPage').inert = open;
  $('#roster').inert = compactLayout.matches && !open;
  if (compactLayout.matches) {
    $('#railToggle').setAttribute('aria-expanded', String(open));
    $('#railToggle').title = open ? '收起侧栏' : '展开侧栏';
    $('#railToggle').setAttribute('aria-label', $('#railToggle').title);
  }
}

function syncPinButton() {
  if (!state.currentRoom) return;
  const key = creatorKey(state.currentRoom);
  const pinned = state.rooms.some(room => creatorKey(room) === key && room.pinned);
  const button = $('#pinWatching');
  button.setAttribute('aria-pressed', String(pinned));
  button.title = pinned ? '取消特别关注' : '特别关注';
  updateText(button.lastElementChild, pinned ? '已特别关注' : '特别关注');
}

const fitLabels = { contain: '完整', auto: '智能裁剪', cover: '铺满' };
let fitMode = 'contain';

function shouldFill(mode, source, target) {
  return mode === 'cover' || (mode === 'auto' && Math.min(source / target, target / source) >= 0.92);
}

function setFitMode(mode) {
  fitMode = Object.hasOwn(fitLabels, mode) ? mode : 'contain';
  const label = fitLabels[fitMode];
  $('#fitLabel').textContent = label;
  const button = $('#fitVideo');
  button.title = '画面显示 · ' + label;
  button.setAttribute('aria-label', button.title);
  for (const option of document.querySelectorAll('[data-fit]')) {
    option.setAttribute('aria-pressed', String(option.dataset.fit === fitMode));
  }
  syncPlayerAspect();
}

function setupToolbar() {
  if (IS_DESKTOP && /Mac/.test(navigator.platform)) document.documentElement.classList.add('mac');
  const modal = $('#importDialog');
  const input = $('#searchInput');
  const results = $('#searchResults');
  $('#emptyAction').addEventListener('click', () => {
    if (state.libraryError) return loadLibrary();
    if (!state.rooms.length) return $('#openImport').click();
    resetFilters();
    render();
    input.focus();
  });
  $('#openImport').addEventListener('click', () => {
    setDrawer(false);
    modal.showModal();
  });
  $('#closeImport').addEventListener('click', () => modal.close());
  modal.addEventListener('click', event => {
    if (event.target === modal) modal.close();
  });
  $('.drawer-shade').addEventListener('click', () => setDrawer(false));
  $('#roster').addEventListener('click', event => {
    if (compactLayout.matches && event.target.closest('[data-creator]')) setDrawer(false);
  });
  $('#fitVideo').addEventListener('click', () => togglePlayerPopover('fitMenu'));
  $('#fitPop').addEventListener('click', event => {
    const option = event.target.closest('[data-fit]');
    if (!option) return;
    closePlayerPopovers();
    setFitMode(option.dataset.fit);
    patchRoomPrefs(currentRoomKey(), { fit: fitMode });
    $('#fitVideo').focus({ preventScroll: true });
  });
  $('#pinWatching').addEventListener('click', async event => {
    if (!state.currentRoom) return;
    const button = event.currentTarget;
    button.disabled = true;
    try { await setCreatorPinned(creatorKey(state.currentRoom), button.getAttribute('aria-pressed') !== 'true'); }
    finally { button.disabled = false; }
  });
  // 播放时单独搜索整个房间库，返回目录时恢复原筛选。
  if (/Mac/.test(navigator.platform)) $('#searchHint').textContent = '⌘ K';
  let active = -1;
  function selectResult(index) {
    results.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const item = results.children[index];
    if (!item) return input.removeAttribute('aria-activedescendant');
    item.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({ block: 'nearest' });
  }
  function dismiss() {
    selectResult(-1);
    results.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  }
  input.addEventListener('input', () => {
    dismiss();
    if (!state.currentRoom) {
      state.query = input.value;
      renderRooms();
      return;
    }
    const query = input.value.trim().toLocaleLowerCase();
    if (!query) return;
    const links = state.rooms.filter(room => matchesRoom(room, query)).map((room, i) => {
      const link = document.createElement('a');
      link.id = 'match-' + i;
      link.setAttribute('role', 'option');
      link.tabIndex = -1;
      link.href = '#/room/' + encodeURIComponent(room.key);
      link.textContent = creatorName(room) + ' · ' + platform(room.platform).name + ' · ' + roomName(room);
      return link;
    });
    results.replaceChildren(...links);
    if (!links.length) results.textContent = '没有匹配的房间';
    results.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (links.length) selectResult(0);
  });
  results.addEventListener('click', dismiss);
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    const count = results.childElementCount;
    if (!results.hidden && count && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      selectResult((active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
    }
    if (event.key !== 'Enter' || event.repeat || !input.value.trim()) return;
    const link = state.currentRoom ? results.children[active] : $('#roomGrid .room-card-link');
    if (!link) return;
    event.preventDefault();
    input.blur();
    link.click();
  });
  $('.brand').addEventListener('click', () => setDrawer(false));
  $('#openAccounts').addEventListener('click', () => setDrawer(false));
  window.addEventListener('hashchange', dismiss);
  input.addEventListener('focus', () => {
    if (compactLayout.matches) setDrawer(false);
    if (state.currentRoom && input.value.trim()) input.dispatchEvent(new Event('input'));
  });
  $('.lookup').addEventListener('focusout', event => {
    if (!event.currentTarget.contains(event.relatedTarget)) dismiss();
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('.search-box')) dismiss();
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        modal.open || !$('#confirmModal').hidden) return;
    if (!$('#accountMask').hidden) {
      if (event.key === 'Escape' && !event.repeat) closeAccounts();
      return;
    }
    if (event.key === 'Escape') {
      if (event.repeat) return;
      const menu = $('.player-menu.is-open');
      if (menu) {
        closePlayerPopovers();
        menu.querySelector('[aria-haspopup]')?.focus({ preventScroll: true });
      } else if (!$('#themeMenu').hidden) {
        toggleThemeMenu(false);
        $('#themeBtn').focus();
      } else if (event.target === input) {
        if (input.value) {
          input.value = '';
          input.dispatchEvent(new Event('input'));
        } else input.blur();
      } else if ($('.hub-shell').classList.contains('drawer-open')) {
        setDrawer(false);
        $('#railToggle').focus();
      } else if (window.livehub?.isDesktop && document.fullscreenElement === $('#watchPlayer')) {
        document.exitFullscreen().catch(() => {});
      } else return;
      event.preventDefault();
      return;
    }
    if (!document.fullscreenElement && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      closePlayerPopovers();
      toggleThemeMenu(false);
      event.preventDefault();
      setDrawer(false);
      input.focus();
      input.select();
      return;
    }
    if (!state.currentRoom || $('.hub-shell').classList.contains('drawer-open') ||
        !$('#themeMenu').hidden || $('.player-menu.is-open')) return;
    const action = playbackShortcut(event);
    if (!action) return;
    event.preventDefault();
    if (typeof action === 'number') {
      const range = $('#volumeRange');
      range.value = String(Math.max(0, Math.min(1, Number(range.value) + action)));
      range.dispatchEvent(new Event('input'));
    } else $(action).click();
    bumpPlayerBar();
  });
  $('#watchPlayer').addEventListener('dblclick', event => {
    if (event.button === 0 && event.target.matches('#watchVideo, #watchPlayer, #danmakuOverlay') && state.currentRoom) enterFullscreen();
  });
}

function playbackShortcut(event) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.target.isContentEditable ||
      event.target.closest('input,textarea,select,[role="textbox"]')) return;
  if (event.target.closest('a,button') && event.key.startsWith('Arrow')) return;
  if (event.key === 'ArrowUp') return 0.05;
  if (event.key === 'ArrowDown') return -0.05;
  if (event.repeat) return;
  if (event.key === ' ' && !event.target.closest('button,a,[role="button"]') &&
      !player.resolving && !player.hostOffline && !player.manualRetryRequired) return '#togglePlay';
  return ({ m: '#toggleSound', d: '#toggleOverlay', f: '#toggleFullscreen' })[event.key.toLowerCase()];
}

function resetFilters() {
  state.platform = 'all';
  state.query = '';
  if (!state.currentRoom) $('#searchInput').value = '';
}

async function loadLibrary() {
  $('#openImport').disabled = $('#emptyAction').disabled = true;
  $('#catalogSubtitle').textContent = '正在读取主播库…';
  try {
    const rooms = await api('/api/rooms');
    if (!Array.isArray(rooms)) throw new Error('房间列表格式异常');
    state.rooms = rooms;
    state.libraryError = false;
  } catch {
    state.libraryError = true;
  }
  $('#emptyAction').disabled = false;
  $('#openImport').disabled = state.libraryError;
  if (window.livehub && state.rooms.length) void loadRoomPrefs({ preload: true });
  render();
  if (state.libraryError) return;
  handleRoute();
  refreshDueRooms();
}

async function init() {
  setupToolbar();
  syncPlayUI();
  window.addEventListener('hashchange', handleRoute);

  // ---- 外观与侧栏：先按存储恢复，再绑交互 ----
  state.theme = readStoredTheme();
  try { state.rail = localStorage.getItem(RAIL_KEY) === '1'; } catch { state.rail = false; }
  applyTheme();
  applyRail();
  compactLayout.addEventListener('change', () => applyRail());
  themeQuery.addEventListener('change', () => {
    if (state.theme === 'follow') applyTheme();
  });
  $('#themeBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    toggleThemeMenu();
  });
  $('#themeMenu').addEventListener('click', (event) => {
    const item = event.target.closest('[data-theme-mode]');
    if (!item) return;
    setTheme(item.dataset.themeMode);
    toggleThemeMenu(false);
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('#themeMenu') && !event.target.closest('#themeBtn')) toggleThemeMenu(false);
  });
  $('#railToggle').addEventListener('click', () => {
    if (compactLayout.matches) return setDrawer(!$('.hub-shell').classList.contains('drawer-open'));
    state.rail = !state.rail;
    try { localStorage.setItem(RAIL_KEY, state.rail ? '1' : '0'); } catch { /* 忽略 */ }
    applyRail(true);
  });
  $('#streamerList').addEventListener('scroll', hideRailTip, { passive: true });

  // ---- 特别关注：收起状态 + 拖拽投放 ----
  try { state.favCollapsed = localStorage.getItem(FAV_KEY) === '1'; } catch { state.favCollapsed = false; }
  const creatorToggle = $('#creatorToggle');
  const setCreatorsCollapsed = collapsed => {
    creatorToggle.setAttribute('aria-expanded', String(!collapsed));
    $('#streamerList').inert = collapsed;
    hideRailTip();
  };
  const creatorsKey = 'livehub:creatorsCollapsed';
  try { setCreatorsCollapsed(localStorage.getItem(creatorsKey) === '1'); }
  catch { setCreatorsCollapsed(false); }
  creatorToggle.addEventListener('click', () => {
    const collapsed = creatorToggle.getAttribute('aria-expanded') === 'true';
    setCreatorsCollapsed(collapsed);
    try { localStorage.setItem(creatorsKey, collapsed ? '1' : '0'); } catch { /* 存储不可用 */ }
  });
  bindSidebarDnd();
  $('#favToggle').addEventListener('click', () => {
    state.favCollapsed = !state.favCollapsed;
    try { localStorage.setItem(FAV_KEY, state.favCollapsed ? '1' : '0'); } catch { /* 忽略 */ }
    const finish = window.hubMotion?.capture([$('#streamerList')]);
    $('#favBlock').classList.toggle('is-collapsed', state.favCollapsed);
    $('#favToggle').setAttribute('aria-expanded', String(!state.favCollapsed));
    $('#favItems').inert = state.favCollapsed;
    $('#favSep').hidden = state.favCollapsed || !$('#streamerList').childElementCount;
    finish?.();
    syncFavOverflow();
  });
  const playerColumn = $('.player-column');
  if (playerColumn && typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(syncPlayerAspect);
    observer.observe(playerColumn);
  }
  $('#addInput').addEventListener('input', () => { $('#addError').textContent = ''; });
  $('#addForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('#addInput').value.trim();
    if (value) addRoom(value);
    else {
      $('#addError').textContent = '请输入直播间链接，或平台和房间号。';
      $('#addInput').focus();
    }
  });
  $('#roomGrid').addEventListener('click', handleRoomGridClick);
  $('#roomGrid').addEventListener('focusin', e => fillCard(e.target.closest('.is-deferred')));
  $('#sortSelect').addEventListener('change', (event) => {
    state.sort = event.target.value;
    renderRooms();

  });
  $('#backToCatalog').addEventListener('click', () => {
    clearPendingRoomSelect();
    location.hash = '#/';
  });
  $('#reloadPlayer').addEventListener('click', () => {
    if (state.currentRoom) {
      player.userPaused = false;
      loadWatchRoom(state.currentRoom, { quality: player.quality, fresh: true });
    }
  });
  // 清晰度 + 线路合并成一个菜单：点选项直接切换，点按钮本身开合菜单
  $('#qualityBtn').addEventListener('click', () => togglePlayerPopover('qualityMenu'));
  $('#qualityOptions').addEventListener('click', (event) => {
    const button = event.target.closest('[data-quality]');
    if (!button) return;
    closePlayerPopovers();
    changeQuality(button.dataset.quality);
  });
  $('#lineOptions').addEventListener('click', (event) => {
    const button = event.target.closest('[data-line]');
    if (!button || player.resolving || player.manualRetryRequired || player.hostOffline) return;
    closePlayerPopovers();
    clearFirstFrameSession();
    if (state.currentRoom?.platform === 'douyin') {
      const old = player.line;
      const protocol = button.dataset.line === 'auto' ? 'auto' : currentQualityStreams()[Number(button.dataset.line)]?.type;
      if (!protocol) return;
      patchRoomPrefs(currentRoomKey(), { douyinProtocol: protocol });
      selectDouyinLine();
      renderQualityControls();
      showQualityHint('');
      if (old !== player.line || player.phase !== 'playing') playStream(currentQualityStreams()[player.line]);
      return;
    }
    player.line = Number(button.dataset.line);
    const stream = currentQualityStreams()[player.line];
    patchRoomPrefs(currentRoomKey(), { line: stream?.lineIndex ?? player.line });
    renderQualityControls();
    playStream(stream);
  });
  // 弹幕设置面板
  $('#resetDanmaku').addEventListener('click', () => saveDanmakuStyle({ ...DANMAKU_STYLE_DEFAULT }));
  $('#openDanmakuSettings').addEventListener('click', () => togglePlayerPopover('danmakuMenu'));
  $('#dmOpacity').addEventListener('input', (event) => saveDanmakuStyle({ opacity: Number(event.target.value) }));
  $('#dmFontSize').addEventListener('input', (event) => saveDanmakuStyle({ fontSize: Number(event.target.value) }));
  $('#dmSpeed').addEventListener('input', (event) => saveDanmakuStyle({ speed: Number(event.target.value) }));
  for (const id of ['#dmOpacity', '#dmFontSize', '#dmSpeed', '#volumeRange']) wireRange($(id));
  $('#dmArea').addEventListener('click', (event) => {
    const button = event.target.closest('[data-area]');
    if (!button) return;
    saveDanmakuStyle({ area: button.dataset.area });
  });
  // 点菜单外任意处收起
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.player-menu')) closePlayerPopovers();
  });
  $('#openAccounts').addEventListener('click', openAccounts);
  $('#closeAccounts').addEventListener('click', closeAccounts);
  $('#accountMask').addEventListener('click', (event) => {
    if (event.target === $('#accountMask')) closeAccounts();
  });
  $('#refreshAccounts').addEventListener('click', async () => {
    if (await loadAccounts()) toast('已重新检测账号状态');
  });
  $('#accountList').addEventListener('click', (event) => {
    const login = event.target.closest('[data-login]');
    if (login) return loginPlatform(login.dataset.login, { reload: login.dataset.relogin === '1' });
    const logout = event.target.closest('[data-logout]');
    if (logout) return logoutPlatform(logout.dataset.logout);
    return undefined;
  });
  // 桌面端登录成功后主进程会广播，这里刷新状态并重连当前房间解锁更高清楚度
  window.livehub?.onAccountError?.(() => toast('账号同步失败，请检查本地存储后重试'));
  window.livehub?.onAccountsChanged?.(accountChanged);
  $('#toggleSound').addEventListener('click', () => {
    const video = $('#watchVideo');
    player.soundUserSet = true;
    video.muted = !(video.muted || video.volume === 0);
    if (!video.muted && video.volume === 0) video.volume = player.lastVolume || 0.25;
    syncSoundUI();
    if (!video.muted && !player.userPaused) video.play().catch(() => {});
  });
  $('#volumeRange').addEventListener('input', (event) => {
    const video = $('#watchVideo');
    player.soundUserSet = true;
    const value = Number(event.target.value);
    if (video.volume > 0) player.lastVolume = video.volume;
    video.volume = value;
    video.muted = value === 0;
    syncSoundUI();
  });
  bindPlaybackRecovery();
  bindPlaybackIndicators();
  for (const event of ['play', 'pause']) {
    $('#watchVideo').addEventListener(event, () => {
      if (player.stallState?.realigning) return;
      syncPlayUI();
      bumpPlayerBar();
    });
  }
  // 取到视频尺寸后立刻贴合比例；resize 覆盖 HLS 切清晰度导致的分辨率变化
  for (const event of ['loadedmetadata', 'resize']) {
    $('#watchVideo').addEventListener(event, syncPlayerAspect);
  }
  // 网络供不上 → 播放器等数据（waiting）。偶尔一次不必管，
  // 短时间内反复出现说明这档码率超出当前网络能力，自动降一档保流畅
  for (const event of ['pause', 'seeking', 'ratechange']) {
    $('#watchVideo').addEventListener(event, resetRecoveredLag);
  }
  $('#watchVideo').addEventListener('waiting', onPlaybackStarved);
  // 恢复播放（playing）后检查有没有落后直播边缘太多，落后就追回来
  $('#watchVideo').addEventListener('playing', onPlaybackRecovered);
  // 播放器尺寸是按「可用区域 + 视频比例」算出来的，窗口一变就得重算
  window.addEventListener('resize', syncPlayerAspect);
  window.addEventListener('resize', () => { if (!$('#catalog')?.hidden) syncFavOverflow(); });
  setupPlayerBarAutoHide();
  loadDanmakuStyle();
  applyDanmakuStyle();
  syncDanmakuSettingsUI();
  $('#toggleOverlay').addEventListener('click', () => {
    setDanmakuOverlay(!player.overlay);
    patchRoomPrefs(currentRoomKey(), { overlay: player.overlay });
  });
  $('#toggleFullscreen').addEventListener('click', () => enterFullscreen());
  hijackVideoFullscreen();
  // 弹幕列表：点提示回到底部；自己滚回底部也要收起提示

  $('#refreshRooms').addEventListener('click', () => refreshRooms({ force: true, silent: false }));
  $('#danmakuForm').addEventListener('submit', (event) => {
    event.preventDefault();
    submitDanmaku();
  });
  $('#danmakuInput').addEventListener('input', syncSendButton);
  // 图标版按钮不能再写 textContent——那会把整个 SVG 冲掉，按钮直接变回文字。
  // 统一的图标/状态同步都在 syncSoundUI() 里。
  // 音量/静音的任何变化（滑块、按钮、系统快捷键）都记到当前直播间名下
  $('#watchVideo').addEventListener('volumechange', () => {
    syncSoundUI();
    saveSoundPrefs();
  });
  $('#clearAll').addEventListener('click', async () => {
    const keys = state.rooms.map(room => room.key);
    const total = keys.length;
    if (!total) return;
    // 和移除单个房间走同一个弹窗（原来用的是系统 confirm，样式完全不搭）
    if (!(await confirmDialog({
      title: '清空房间库',
      text: `将从主播库移除全部 ${total} 个房间，之后需要重新导入才能找回。`,
      confirmText: '清空',
    }))) return;
    $('#clearAll').disabled = true;
    const results = await Promise.allSettled(keys.map(key => api('/api/rooms/' + encodeURIComponent(key), { method: 'DELETE' })));
    const removed = new Set(keys.filter((_, i) => results[i].status === 'fulfilled'));
    state.rooms = state.rooms.filter(room => !removed.has(room.key));
    if (removed.has(state.currentRoom?.key)) location.hash = '#/';
    if (removed.size) resetFilters();
    render();
    $('#clearAll').disabled = false;
    if (removed.size < keys.length) toast(`还有 ${keys.length - removed.size} 个房间未移除，请重试`);
    else toast(state.rooms.length ? '已移除原有房间' : '已清空房间库');
  });

  loadAccounts();
  await loadLibrary();
  setInterval(refreshDueRooms, REFRESH_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (state.rooms.some(needsRecheck)) scheduleCatalogRecovery(true);
    else refreshDueRooms();
  });

  // 关闭 App / 切到后台前，把还没发出去的观看偏好补发掉
  window.addEventListener('pagehide', flushAllRoomPrefs);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushAllRoomPrefs();
  });
}

init();
