// 离线基准。所有房间和视频数据均为合成数据，永远不读写用户目录。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FlvTagSplitter } from '../server/proxy.js';

async function measure(name, run) {
  await run();
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(name, '中位数', samples[3].toFixed(2), 'ms');
}

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-bench-'));
process.env.LIVEHUB_DATA_DIR = dir;
try {
  for (const count of [6, 300]) {
    const rooms = Array.from({ length: count }, (_, i) => ({
      key: 'huya:' + i, platform: 'huya', roomId: String(i), order: i, title: '直播间 ' + i,
      anchor: '主播' + i, cover: 'https://example.org/cover/' + i, live: true, online: 10,
    }));
    const file = path.join(dir, 'rooms.json');
    await fs.writeFile(file, JSON.stringify({ rooms }, null, 2));
    const store = await import('../server/store.js?size=' + count);
    let online = 10;
    await measure(count + ' 个房间刷新落盘', async () => {
      online++;
      const patches = new Map(rooms.map(r => [r.key, { online }]));
      if (store.updateRooms) await store.updateRooms(patches);
      else for (const [key, patch] of patches) await store.updateRoom(key, patch);
    });
    const saved = JSON.parse(await fs.readFile(file, 'utf8')).rooms;
    assert.deepEqual(saved, rooms.map(room => ({ ...room, online })));
  }
} finally {
  await fs.rm(dir, { recursive: true });
}

for (const [size, chunk, count] of [[32, 16, 512], [512, 4, 32], [1024, 1, 4]]) {
  const tag = Buffer.alloc(size * 1024 + 15, 0x55);
  tag[0] = 9;
  tag.writeUIntBE(size * 1024, 1, 3);
  tag.writeUInt32BE(tag.length - 4, tag.length - 4);
  const pieces = [];
  for (let i = 0; i < tag.length; i += chunk * 1024) pieces.push(tag.subarray(i, i + chunk * 1024));
  await measure(`FLV ${size} KiB/tag × ${count}，分块 ${chunk} KiB`, () => {
    const splitter = new FlvTagSplitter();
    splitter.push(Buffer.from('464c5601050000000900000000', 'hex'));
    let n = 0;
    for (let i = 0; i < count; i++) {
      for (const piece of pieces) {
        for (const output of splitter.push(piece)) {
          assert.equal(output.buf.length, tag.length);
          n++;
        }
      }
    }
    assert.equal(n, count);
  });
}
