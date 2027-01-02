import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-douyin-'));
process.env.LIVEHUB_DATA_DIR = dir;
after(() => fs.rm(dir, { recursive: true }));

const reply = (room) => Response.json({ data: { data: [room] } });
const live = () => reply({
  status: 2,
  title: '验证直播画质',
  stream_url: {
    flv_pull_url: { HD1: 'https://media.invalid/sample.flv' },
    hls_pull_url_map: { HD1: 'https://media.invalid/sample.m3u8' },
  },
});

let sequence = 0;
async function mockDouyin(t, enter, page = () => new Response(''), delays = null) {
  // 每个用例独立会话。只跳过重握手等待，保留请求次序和真实的响应解析。
  const { resolve } = await import(`../server/resolvers/douyin.js?test=${sequence++}`);
  const calls = [];
  let pages = 0;
  let enters = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { pathname } = new URL(url);
    if (pathname === '/sample') {
      calls.push('page');
      return page(++pages);
    }
    assert.equal(pathname, '/webcast/room/web/enter/');
    calls.push('enter');
    return enter(++enters, opts);
  });
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    if (delays) delays.push(delay);
    else assert.ok(delay >= 700 && delay <= 1300);
    calls.push('delay');
    queueMicrotask(fn);
  });
  return { calls, open: (options) => resolve('sample', options) };
}

const single = ['page', 'enter'];
const retried = [...single, 'delay', ...single];

test('抖音 200 空正文触发一次重新初始化，使用新会话取得同档 FLV 和 HLS', async t => {
  const { calls, open } = await mockDouyin(t, (n, opts) => {
    assert.equal(opts.headers.Cookie, 'sample=' + n);
    return n === 1 ? new Response('', { headers: { 'Content-Type': 'application/json' } }) : live();
  }, n => new Response('', { headers: { 'Set-Cookie': 'sample=' + n } }));
  const result = await open();
  assert.equal(result.live, true);
  assert.equal(result.quality, 'HD1');
  assert.deepEqual(result.streams.map(s => s.type), ['flv', 'hls']);
  assert.deepEqual(calls, retried);
});

for (const [name, enter, code, expected] of [
  ['持续空白', () => new Response(' \n\t'), 'DOUYIN_EMPTY_RESPONSE', retried],
  ['房间字段缺失', () => Response.json({ data: {} }), 'DOUYIN_ROOM_MISSING', retried],
  ['空白后缺房间', n => n === 1 ? new Response('') : Response.json({}), 'DOUYIN_ROOM_MISSING', retried],
  ['缺房间后空白不触发桌面回退', n => n === 1 ? Response.json({}) : new Response(''), 'DOUYIN_ROOM_MISSING', retried],
  ['空白后要求验证', n => n === 1 ? new Response('') : Response.json({ message: '请完成验证' }), 'DOUYIN_VERIFICATION', retried],
  ['HTML', () => new Response('<html>private-marker</html>'), 'DOUYIN_INVALID_RESPONSE', single],
  ['截断 JSON', () => new Response('{"private-marker":'), 'DOUYIN_INVALID_RESPONSE', single],
  ['数组伪装房间', () => reply({ status: 4, web_rid: ['sample'] }), 'DOUYIN_INVALID_RESPONSE', single],
  ['数组伪装下播', () => reply({ status: [4] }), 'DOUYIN_INVALID_RESPONSE', single],
  ['布尔值伪装成功', () => Response.json({ status_code: false, data: { data: [{ status: 4 }] } }), 'DOUYIN_INVALID_RESPONSE', single],
  ['缺少开播状态', () => reply({}), 'DOUYIN_INVALID_RESPONSE', single],
  ['HTML 验证提示', () => new Response('<title>安全验证</title>private-marker'), 'DOUYIN_VERIFICATION', single],
  ['JSON 验证提示', () => Response.json({ data: { prompts: '请验证 private-marker' } }), 'DOUYIN_VERIFICATION', single],
  ['JSON 频控提示', () => Response.json({ status_msg: '访问频繁 private-marker' }), 'DOUYIN_RATE_LIMIT', single],
  ['HTTP 429', () => new Response('private-marker', { status: 429 }), 'DOUYIN_RATE_LIMIT', single],
  ['HTTP 403', () => new Response('private-marker', { status: 403 }), 'DOUYIN_ACCESS_DENIED', single],
  ['在播但缺少流地址', () => reply({ status: 2 }), 'DOUYIN_NO_STREAM', single],
]) {
  test('抖音 ' + name + ' 返回固定提示并限制重试', async t => {
    const { calls, open } = await mockDouyin(t, enter);
    await assert.rejects(open(), err => {
      assert.equal(err.code, code);
      assert.equal(err.retryable, false);
      assert.doesNotMatch(err.message, /private-marker/);
      return true;
    });
    assert.deepEqual(calls, expected);
  });
}

test('等待重试时桌面窗口出现访问限制，不再重建会话', async t => {
  const { calls, open } = await mockDouyin(t, () => new Response(''));
  const checkAccess = () => {
    if (calls.includes('delay')) throw Object.assign(new Error('暂停'), { retryable: false });
  };
  await assert.rejects(open({ checkAccess }), { retryable: false });
  assert.deepEqual(calls, [...single, 'delay']);
});

test('抖音重建会话时页面限流，停止后续取流', async t => {
  const { calls, open } = await mockDouyin(t, () => new Response(''),
    n => new Response('', { status: n === 1 ? 200 : 429 }));
  await assert.rejects(open(), { code: 'DOUYIN_RATE_LIMIT', retryable: false });
  assert.deepEqual(calls, [...single, 'delay', 'page']);
});

test('抖音初始化页面提示验证时不取流，之后手动重试会重新检查页面', async t => {
  const { calls, open } = await mockDouyin(t, live, n =>
    new Response(n === 1 ? '<title>安全验证</title>' : '<title>直播</title>'));
  await assert.rejects(open(), { code: 'DOUYIN_VERIFICATION', retryable: false });
  assert.deepEqual(calls, ['page']);
  assert.equal((await open()).live, true);
  assert.deepEqual(calls, ['page', ...single]);
});

test('抖音并发开播检查复用首个页面请求，普通标题不误报验证', async t => {
  const { calls, open } = await mockDouyin(t, live);
  const rooms = await Promise.all([open({ metadataOnly: true }), open()]);
  assert.ok(rooms.every(room => room.live));
  assert.deepEqual(calls, ['page', 'enter', 'enter']);
});

test('抖音 metadataOnly 只检查开播状态，未开播正常返回，不申请备用会话', async t => {
  const { calls, open } = await mockDouyin(t, n => reply({ status: n === 1 ? 2 : 4 }));
  const meta = await open({ metadataOnly: true });
  assert.equal(meta.live, true);
  assert.deepEqual(meta.streams, []);
  assert.equal((await open()).live, false);
  assert.deepEqual(calls, [...single, 'enter']);
});

test('抖音网络故障保留给播放器处理，不消耗会话重试', async t => {
  const { calls, open } = await mockDouyin(t, () => { throw new TypeError('fetch failed'); });
  await assert.rejects(open(), TypeError);
  assert.deepEqual(calls, single);
});

test('抖音同时保留未知档位与已知档位，过滤空字段并保持同档 FLV 优先', async t => {
  const { open } = await mockDouyin(t, () => reply({ status: 2, stream_url: {
    flv_pull_url: { FUTURE: 'https://media.invalid/f.flv', SD1: null, HD1: 'https://media.invalid/hd.flv' },
    hls_pull_url_map: { HD1: 'https://media.invalid/hd.m3u8', OTHER: {} },
    hls_pull_url: 'https://media.invalid/hd.m3u8',
  } }));
  const data = await open();
  assert.deepEqual(data.streams.map(line => [line.quality, line.type]),
    [['HD1', 'flv'], ['HD1', 'hls'], ['FUTURE', 'flv']]);
  assert.deepEqual(data.qualities.map(q => q.id), ['HD1', 'FUTURE']);
});

for (const [name, stream_url, expected] of [
  ['单 HLS', { hls_pull_url: 'https://media.invalid/s.m3u8' }, ['hls']],
  ['SDK 数组字符串', { pull_data: { stream_data: JSON.stringify({ data: [
    null, { main: { flv: 'https://media.invalid/s.flv' } },
  ] }) } }, ['flv']],
  ['SDK 档位对象', { pull_data: { stream_data: '{' }, live_core_sdk_data: { pull_data: { stream_data: {
    data: { hd: { main: { flv: 'https://media.invalid/s.flv', hls: 'https://media.invalid/s.m3u8' } } },
  } } } }, ['flv', 'hls']],
  ['无效映射回退 SDK', { flv_pull_url: 'bad', pull_data: { stream_data: {
    data: { hd: { main: { hls: 'https://media.invalid/s.m3u8' } } },
  } } }, ['hls']],
  ['主映射有效时不混入 SDK', { flv_pull_url: { HD1: 'https://media.invalid/s.flv' },
    pull_data: { stream_data: { data: [{ main: { hls: 'https://media.invalid/s.m3u8' } }] } } }, ['flv']],
]) {
  test('抖音解析 ' + name, async t => {
    const { open } = await mockDouyin(t, () => reply({ status: 2, stream_url }));
    assert.deepEqual((await open()).streams.map(line => line.type), expected);
  });
}

test('抖音异常流字段不能生成伪线路或触发新请求', async t => {
  const { calls, open } = await mockDouyin(t, () => reply({ status: 2, stream_url: {
    hls_pull_url_map: ['junk'], flv_pull_url: { HD1: {} },
    pull_data: { stream_data: { data: { SD1: { main: null } } } },
  } }));
  await assert.rejects(open(), { code: 'DOUYIN_NO_STREAM', retryable: false });
  assert.deepEqual(calls, single);
});

const pageStream = { flv_pull_url: { HD1: 'https://sample.douyincdn.com/mock.flv' } };

test('首次空白且页面已开播，直接使用同房间档位，不重建会话', async t => {
  const { calls, open } = await mockDouyin(t, () => new Response(' '));
  const data = await open({ desktopLive: { read: () => pageStream, watch: assert.fail } });
  assert.equal(data.streams[0].url, pageStream.flv_pull_url.HD1);
  assert.equal(data.qualityMode, 'local');
  assert.deepEqual(calls, single);
});

test('退避期间收到在播结果时取消监听且不再请求，读取时重新检查权限', async t => {
  const { calls, open } = await mockDouyin(t, () => new Response(''));
  let ready = false, detached = false;
  const data = await open({ desktopLive: {
    read: () => ready ? pageStream : null,
    watch(wake) {
      ready = true;
      wake();
      return () => { detached = true; };
    },
  }, checkAccess: () => { if (ready) assert.ok(detached); } });
  assert.equal(data.live, true);
  assert.equal(detached, true);
  assert.deepEqual(calls, [...single, 'delay']);
});

test('重建会话返回验证时，即使页面刚刚出流也必须停止', async t => {
  let ready = false;
  const { calls, open } = await mockDouyin(t, () => new Response(''), n => {
    if (n === 2) ready = true;
    return new Response('', { status: ready ? 429 : 200 });
  });
  await assert.rejects(open({ desktopLive: { read: () => ready ? pageStream : null, watch() {} } }),
    { code: 'DOUYIN_RATE_LIMIT', retryable: false });
  assert.deepEqual(calls, [...single, 'delay', 'page']);
});

test('官方页面在会话重建期间就绪，重建完成并确认权限后才采纳', async t => {
  let ready = false;
  const { calls, open } = await mockDouyin(t, () => new Response(''), n => {
    if (n === 2) ready = true;
    return new Response('');
  });
  const result = await open({ desktopLive: { read: () => ready ? pageStream : null, watch() {} } });
  assert.equal(result.live, true);
  assert.deepEqual(calls, [...single, 'delay', 'page']);
});

test('首轮空白但页面为下播，保留正常重试预算并解除监听', async t => {
  const { calls, open } = await mockDouyin(t, n => n === 1 ? new Response('') : reply({ status: 4 }));
  let detached = false;
  const result = await open({ desktopLive: {
    read: () => ({ offline: true }), watch: () => () => { detached = true; },
  } });
  assert.equal(result.live, false);
  assert.equal(detached, true);
  assert.deepEqual(calls, retried);
});

for (const [name, enter, error, expected, metadataOnly] of [
  ['下播', () => reply({ status: 4 }), null, single],
  ['接口有流', live, null, single],
  ['缺失房间', () => Response.json({ data: {} }), 'DOUYIN_ROOM_MISSING', retried],
  ['验证', () => Response.json({ message: '请完成验证' }), 'DOUYIN_VERIFICATION', single],
  ['目录查询', () => new Response(''), 'DOUYIN_EMPTY_RESPONSE', retried, true],
  ['跳转到验证页', () => new Response('', { status: 302 }), 'DOUYIN_INVALID_RESPONSE', single],
  ['非 200 空响应', () => new Response(null, { status: 204 }), 'DOUYIN_INVALID_RESPONSE', single],
  ['正文异常', () => new Response('<html>'), 'DOUYIN_INVALID_RESPONSE', single],
]) {
  test('页面更早就绪也不能抢占' + name, async t => {
    const { calls, open } = await mockDouyin(t, enter);
    const task = open({ metadataOnly, desktopLive: { read: assert.fail, watch: assert.fail } });
    if (error) await assert.rejects(task, { code: error });
    else assert.equal((await task).live, name === '接口有流');
    assert.deepEqual(calls, expected);
  });
}

test('抖音 metadataOnly 开播检测不携带登录 sessionid，且不被后续播放请求污染共享会话', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=mock-sid; sessionid_ss=mock-sid-ss');
  t.after(() => removeAccount('douyin'));

  const seenCookies = [];
  const { open } = await mockDouyin(t, (_n, opts) => {
    seenCookies.push(opts.headers.Cookie || '');
    return live();
  }, () => new Response('', { headers: { 'Set-Cookie': 'ttwid=anon-fresh' } }));

  const first = await open({ metadataOnly: true });
  assert.equal(first.live, true);
  const full = await open({ metadataOnly: false });
  assert.equal(full.live, true);
  const second = await open({ metadataOnly: true });
  assert.equal(second.live, true);

  assert.doesNotMatch(seenCookies[0], /sessionid/);
  assert.match(seenCookies[0], /ttwid=anon-fresh/);
  assert.match(seenCookies[1], /sessionid=mock-sid/);
  assert.match(seenCookies[1], /ttwid=anon-fresh/);
  assert.doesNotMatch(seenCookies[2], /sessionid/);
  assert.match(seenCookies[2], /ttwid=anon-fresh/);
});

test('抖音登录取流空正文时只用原有一次重试匿名取流，下一次播放仍优先登录态', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=fixture; sessionid_ss=fixture');
  t.after(() => removeAccount('douyin'));
  const cookies = [];
  const { open, calls } = await mockDouyin(t, (n, opts) => {
    cookies.push(opts.headers.Cookie);
    return n === 1 ? new Response('') : live();
  }, n => new Response('', { headers: { 'Set-Cookie': 'ttwid=anon-' + n } }));

  const result = await open();
  assert.ok(result.live && result.streams.length);
  assert.deepEqual(calls, ['page', 'enter', 'delay', 'page', 'enter']);
  assert.match(cookies[0], /sessionid=fixture/);
  assert.equal(cookies[1], 'ttwid=anon-2');
  await open();
  assert.match(cookies[2], /sessionid=fixture/);
});

test('抖音登录取流返回缺字段时重试保留账号', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=fixture');
  t.after(() => removeAccount('douyin'));
  const { open } = await mockDouyin(t, (n, opts) => {
    assert.match(opts.headers.Cookie, /sessionid=fixture/);
    return n === 1 ? Response.json({ data: { data: [] } }) : live();
  });
  assert.equal((await open()).live, true);
});

test('桌面登录取流空正文时复用刚建立的公开会话，不重复加载页面，过期后重新检查', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=fixture');
  t.after(() => removeAccount('douyin'));
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const cookies = [];
  const { calls, open } = await mockDouyin(t, (n, opts) => {
    cookies.push(opts.headers.Cookie);
    return n % 2 ? new Response('') : live();
  }, n => new Response('', { headers: { 'Set-Cookie': 'ttwid=public-' + n } }));
  const desktopLive = { read: () => null, watch() {} };
  assert.ok((await open({ desktopLive })).live);
  assert.deepEqual(calls, ['page', 'enter', 'delay', 'enter']);
  assert.match(cookies[0], /sessionid=fixture/);
  assert.equal(cookies[1], 'ttwid=public-1');
  now += 60001;
  assert.ok((await open({ desktopLive })).live);
  assert.deepEqual(calls.slice(4), ['enter', 'delay', 'page', 'enter']);
  assert.match(cookies[2], /sessionid=fixture/);
  assert.equal(cookies[3], 'ttwid=public-2');
});

test('桌面登录空响应将握手和接口计入等待预算，重试前复核会话年龄', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=fixture');
  t.after(() => removeAccount('douyin'));
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const waits = [];
  const { calls, open } = await mockDouyin(t, n => {
    now += 200;
    return n % 2 ? new Response('') : live();
  }, () => {
    now += 100;
    return new Response('', { headers: { 'Set-Cookie': 'ttwid=fixture' } });
  }, waits);
  const desktopLive = { waitMs: 2100, read: () => null, watch() { now += 1400; } };
  await open({ desktopLive });
  assert.deepEqual(waits, [1400]);
  assert.deepEqual(calls, ['page', 'enter', 'delay', 'enter']);
  now = 159000;
  await open({ desktopLive });
  assert.deepEqual(calls.slice(4), ['enter', 'delay', 'page', 'enter']);
  now += 61000;
  await open({ desktopLive });
  assert.deepEqual(waits, [1400, 1500, 1500]);
  assert.deepEqual(calls.slice(8), ['enter', 'delay', 'page', 'enter']);
});

for (const [name, response, expected] of [
  ['开播', live, 'page'],
  ['无播放地址', () => reply({ status: 2 }), 'DOUYIN_NO_STREAM'],
  ['下播', () => reply({ status: 4 }), 'offline'],
  ['限流', () => new Response('', { status: 429 }), 'DOUYIN_RATE_LIMIT'],
  ['身份不符', () => reply({ status: 2, web_rid: 'other' }), 'ROOM_MISMATCH'],
]) {
  test('重试期间同房页面就绪，优先核对接口结果 · ' + name, async t => {
    let ready = false;
    const { calls, open } = await mockDouyin(t, n => {
      if (n === 1) return new Response('');
      ready = true;
      return response();
    });
    const task = open({ desktopLive: { read: () => ready ? pageStream : null, watch() {} } });
    if (expected === 'page') assert.equal((await task).streams[0].url, pageStream.flv_pull_url.HD1);
    else if (expected === 'offline') assert.equal((await task).live, false);
    else await assert.rejects(task, { code: expected });
    assert.deepEqual(calls, retried);
  });
}

test('桌面完整登录态首次直接请求，空白后在退避期间完成隔离握手', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=fixture; ttwid=account');
  t.after(() => removeAccount('douyin'));
  const cookies = [];
  let watching = false;
  const { calls, open } = await mockDouyin(t, (n, opts) => {
    cookies.push(opts.headers.Cookie);
    return n === 1 ? new Response('') : live();
  }, () => {
    assert.ok(watching);
    return new Response('', { headers: { 'Set-Cookie': 'ttwid=public' } });
  });
  const desktopLive = { read: () => null, watch() { watching = true; return () => { watching = false; }; } };
  assert.ok((await open({ desktopLive })).live);
  assert.deepEqual(calls, ['enter', 'delay', 'page', 'enter']);
  assert.equal(watching, false);
  assert.match(cookies[0], /ttwid=account/);
  assert.equal(cookies[1], 'ttwid=public');
});

test('登录请求空白且页面在退避中就绪，握手返回限流仍停止并移除监听', async t => {
  const { saveAccount, removeAccount } = await import('../server/accounts.js');
  await saveAccount('douyin', 'sessionid=fixture; ttwid=account');
  t.after(() => removeAccount('douyin'));
  let ready = false, removed = false;
  const { calls, open } = await mockDouyin(t, () => new Response(''), () => new Response('', { status: 429 }));
  const desktopLive = { read: () => ready ? pageStream : null, watch(wake) {
    ready = true;
    wake();
    return () => { removed = true; };
  } };
  await assert.rejects(open({ desktopLive }), { code: 'DOUYIN_RATE_LIMIT' });
  assert.equal(removed, true);
  assert.deepEqual(calls, ['enter', 'delay', 'page']);
});

test('桌面取流超时只接续同房间最新可播放结果，不重建会话', async t => {
  const timeout = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  const { calls, open } = await mockDouyin(t, () => { throw timeout; });
  const ok = await open({ desktopLive: { read: () => pageStream } });
  assert.equal(ok.streams[0].url, pageStream.flv_pull_url.HD1);
  assert.deepEqual(calls, single);
  for (const data of [null, {}, { offline: true }, { blocked: true }]) {
    await assert.rejects(open({ desktopLive: { read: () => data } }), e => e === timeout);
  }
  await assert.rejects(open({ metadataOnly: true, desktopLive: { read: assert.fail } }), e => e === timeout);
});

test('取流慢时仅在官方页已就绪的情况下取消等待，复核页面代次', async t => {
  const timer = new AbortController();
  const native = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 5000 ? timer.signal : native(ms));
  let reads = 0;
  const { open } = await mockDouyin(t, (_, opts) => {
    timer.abort(new DOMException('timeout', 'TimeoutError'));
    opts.signal.throwIfAborted();
    return live();
  });
  const result = await open({ desktopLive: { read() { reads++; return pageStream; } } });
  assert.equal(reads, 2);
  assert.equal(result.streams[0].url, pageStream.flv_pull_url.HD1);
});

test('取流超时不能复用已切走的页面或覆盖平台拒绝', async t => {
  const { open } = await mockDouyin(t, n => {
    if (n === 1) throw new DOMException('timeout', 'TimeoutError');
    return new Response('', { status: 403 });
  });
  const changed = new Error('changed');
  await assert.rejects(open({ desktopLive: { read() { throw changed; } } }), e => e === changed);
  await assert.rejects(open({ desktopLive: { read: assert.fail } }), { code: 'DOUYIN_ACCESS_DENIED' });
});

test('已收到响应头时继续读取平台验证结果，不被页面超时接续打断', async t => {
  const timer = new AbortController();
  const native = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 5000 ? timer.signal : native(ms));
  const { open } = await mockDouyin(t, (_, opts) => {
    const response = new Response('', { status: 403 });
    response.text = async () => {
      timer.abort(new DOMException('timeout', 'TimeoutError'));
      opts.signal.throwIfAborted();
      return '';
    };
    return response;
  });
  await assert.rejects(open({ desktopLive: { read: assert.fail } }), { code: 'DOUYIN_ACCESS_DENIED' });
});
