import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { connect, ingest, ingestPush } from '../server/danmaku/douyin.js';

function field(number, value) {
  const bytes = Buffer.from(value);
  assert.ok(bytes.length < 128);
  return Buffer.concat([Buffer.from([number * 8 + 2, bytes.length]), bytes]);
}
function chat(id) {
  return field(1, Buffer.concat([
    field(1, 'WebcastChatMessage'), field(2, field(3, '模拟弹幕')), Buffer.from([24, ...id]),
  ]));
}

test('推送解压后和初始弹幕按完整 ID 去重，同内容不同 ID 保留，不干扰未完成的 HTTP 分片', async t => {
  const received = [];
  const handle = await connect({ roomId: 'sample', onMessage: msg => received.push(msg) });
  t.after(() => handle.close());
  const a = chat([128, 128, 128, 128, 128, 128, 128, 128, 127]);
  const b = chat([129, 128, 128, 128, 128, 128, 128, 128, 127]);
  assert.equal(ingest('sample', a), 1);
  const c = chat([3]);
  assert.equal(ingest('sample', c.subarray(0, 5)), 0);
  const push = field(8, gzipSync(Buffer.concat([a, b])));
  assert.equal(ingestPush('other', push), 0);
  assert.equal(ingestPush('sample', push), 1);
  assert.equal(ingestPush('sample', push), 0);
  assert.equal(ingest('sample', c.subarray(5)), 1);
  assert.equal(received.length, 3);
  assert.ok(received.every(msg => msg.content === '模拟弹幕' && !('id' in msg)));
  handle.close();
  assert.equal(ingestPush('sample', field(8, chat([4]))), 0);
});

test('损坏、超长推送不影响下一条，兼容未压缩负载和十字节序号', async t => {
  const handle = await connect({ roomId: 'sample' });
  t.after(() => handle.close());
  assert.equal(ingestPush('sample', field(8, [31, 139, 8])), 0);
  assert.equal(ingestPush('sample', Buffer.alloc(512 * 1024 + 1)), 0);
  const seq = Buffer.from([8, ...Array(9).fill(255), 1]);
  assert.equal(ingestPush('sample', Buffer.concat([seq, field(8, chat([2]))])), 1);
});
