import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-huya-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true }));
const { resolve } = await import('../server/resolvers/huya.js');
const { withProxy } = await import('../server/room-view.js');

const { resolveFreshUrl } = await import('../server/room-service.js');

test('虎牙跨房间画质偏好只在目标房间支持时生效，菜单、线路和轮换参数一致', async t => {
  let rates = [0, 2000, 500];
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname === '/') return Response.json({});
    return Response.json({ status: 200, data: {
      liveStatus: 'ON',
      liveData: { profileRoom: 42, bitRateInfo: JSON.stringify(
        rates.map(iBitRate => ({ iBitRate, sDisplayName: String(iBitRate) }))
      ) },
      stream: { baseSteamInfoList: ['TX', 'AL'].map(sCdnType => ({
        sCdnType, sFlvUrl: 'https://test.huya.com', sStreamName: 'demo', sFlvAntiCode: 'mock=1',
      })) },
    } });
  });
  async function check(request, expected) {
    const room = await resolve('42', { ratio: request });
    assert.equal(room.quality, String(expected));
    assert.equal(room.qualities.filter(q => q.id === room.quality).length, 1);
    assert.equal(room.streams.length, 2);
    for (const line of room.streams) {
      assert.equal(line.bitRate, expected);
      assert.equal(new URL(line.url).searchParams.get('ratio'), expected ? String(expected) : null);
    }
    for (const line of withProxy(room, 'huya').streams) {
      assert.equal(new URL(line.url, 'http://localhost').searchParams.get('b'), String(expected));
    }
  }
  await check('2000', 2000);
  rates = [0, 500];
  await check('2000', 0);
  const fresh = await resolveFreshUrl('huya', '42', '', '2000');
  assert.equal(new URL(fresh).searchParams.has('ratio'), false);
  await check(500, 500);
  rates = [-1, 'bad', 500, '1500', 1500];
  await check('2000', 1500);
  rates = [];
  await check('2000', 0);
});
