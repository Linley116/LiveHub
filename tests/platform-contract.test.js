import test from 'node:test';
import assert from 'node:assert/strict';
import { roomResult, resolvePlatform } from '../server/resolvers/contract.js';

const line = { type: 'flv', url: 'https://media.invalid/live.flv', rate: 0 };
const live = { roomId: '42', live: true, streams: [line] };

test('房间结果只保留有效字段，清理非媒体地址和未知协议，不丢失数值零', () => {
  const invalid = [null, {}, { ...line, url: 'data:,bad' }, { ...line, type: 'rtmp' },
    { ...line, url: 'https://user@media.invalid/file' }];
  const data = roomResult('huya', '42', {
    ...live, extra: 'private-marker', title: [], anchor: {}, avatar: 1, online: 0, quality: 0,
    qualities: [null, { id: 0, name: '原画', extra: 'private-marker' }, { id: 'future' }],
    streams: [...invalid, { ...line, lineIndex: 0, extra: 'private-marker' }],
  });
  assert.equal(data.title, '');
  assert.equal(data.anchor, '');
  assert.equal(data.avatar, '');
  assert.equal(data.online, 0);
  assert.equal(data.quality, '0');
  assert.deepEqual(data.qualities.map(q => q.name), ['原画', 'future']);
  assert.deepEqual(data.streams, [{ ...line, name: 'FLV', lineIndex: 0 }]);
  assert.ok(!JSON.stringify(data).includes('private-marker'));
  assert.throws(() => roomResult('huya', '42', { ...live, streams: invalid }), { code: 'NO_STREAM' });
});

test('目录与离线结果不携带播放地址或备用回调，缺失状态不会判成下播', () => {
  for (const raw of [null, {}, { ...live, live: 'false' }, { ...live, live: 0 }]) {
    assert.throws(() => roomResult('douyin', '42', raw), { code: 'UNKNOWN_STATUS' });
  }
  for (const metadataOnly of [true, false]) {
    const result = roomResult('douyu', '42', { ...live, live: metadataOnly, loadAlternates() {} }, { metadataOnly });
    assert.deepEqual(result.streams, []);
    assert.equal(result.loadAlternates, undefined);
  }
});

test('主线路和延迟返回的备用线路执行相同校验，解析不提前触发备用请求', async () => {
  let calls = 0;
  const data = await resolvePlatform({ id: 'douyu', resolve: async () => ({
    ...live, loadAlternates: async () => {
      calls++;
      return [null, { ...line, type: 'hls', name: '备用' }, { ...line, type: 'unknown' }];
    },
  }) }, '42', {});
  assert.equal(calls, 0);
  assert.deepEqual(await data.loadAlternates(), [{ ...line, type: 'hls', name: '备用' }]);
  assert.equal(calls, 1);
});
