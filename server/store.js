// 本地 JSON 存储：保存关注列表（不落任何账号信息）
import { recoverableJSON } from './lib/json-file.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 打包成 App 后 .app 内部是只读的，数据目录由主进程指到 userData
const DATA_DIR = process.env.LIVEHUB_DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'rooms.json');

let cache;
const disk = recoverableJSON(FILE, data => Array.isArray(data?.rooms) &&
  data.rooms.every(room => typeof room?.key === 'string'), { rooms: [] });

function read() {
  return cache ??= disk.load().then(data => data.rooms).catch(err => {
    cache = undefined;
    throw err;
  });
}

async function write(rooms) {
  await disk.write({ rooms });
  cache = rooms;
}

// 把读、改、写作为整体排队。外部网络请求不占队列，写失败则保留上一个快照。
let writeQueue = Promise.resolve();
function mutate(change) {
  const task = writeQueue.then(async () => {
    const { next, result } = change(await read());
    if (next) await write(next);
    return result;
  });
  writeQueue = task.catch(() => {});
  return task;
}

export const roomKey = (platform, roomId) => `${platform}:${roomId}`;

export async function listRooms() {
  return [...await read()];
}

export async function getRoom(key) {
  const rooms = await read();
  return rooms.find((r) => r.key === key) || null;
}

export function addRoom(room) {
  return mutate((rooms) => {
    const key = roomKey(room.platform, room.roomId);
    const exists = rooms.find((r) => r.key === key);
    if (exists) return { result: { room: exists, added: false } };
    const record = { key, order: rooms.length, addedAt: Date.now(), ...room };
    return { next: [...rooms, record], result: { room: record, added: true } };
  });
}

// 只合并补丁，保留网络请求期间发生的置顶、改名和排序，已删除的房间不会复活。
export function updateRooms(patches, snapshots, guards) {
  return mutate((rooms) => {
    const updated = new Map();
    const next = rooms.map((room) => {
      const patch = patches.get(room.key);
      if (!patch || guards?.get(room.key)?.() === false) return room;
      const before = snapshots?.get(room.key);
      if (before && (before.addedAt !== room.addedAt || before.lastChecked !== room.lastChecked)) return room;
      const record = { ...room, ...patch };
      updated.set(room.key, record);
      return record;
    });
    return { next: updated.size ? next : null, result: updated };
  });
}

export async function updateRoom(key, patch) {
  const updated = await updateRooms(new Map([[key, patch]]));
  return updated.get(key) || null;
}

export function removeRoom(key) {
  return mutate((rooms) => {
    const keep = rooms.filter((r) => r.key !== key);
    if (keep.length === rooms.length) return { result: false };
    return { next: keep.map((room, order) => ({ ...room, order })), result: true };
  });
}

export function reorderRooms(keys) {
  return mutate((rooms) => {
    const map = new Map(rooms.map((r) => [r.key, r]));
    const order = new Set([...keys, ...map.keys()]);
    const next = [...order].filter(k => map.has(k)).map((k, i) => ({ ...map.get(k), order: i }));
    return { next, result: next };
  });
}
