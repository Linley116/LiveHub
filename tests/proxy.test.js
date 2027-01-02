import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import { Writable } from 'node:stream';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const dir = await fs.mkdtemp(path.join(tmpdir(), 'livehub-proxy-'));
process.env.LIVEHUB_DATA_DIR = dir;
process.env.LIVEHUB_FLV_JITTER_MS = '0';
after(() => fs.rm(dir, { recursive: true }));
const { FlvTagSplitter, FlvTimeline, HuyaFrameClock, proxyHandler } = await import('../server/proxy.js');
const header = Buffer.from('464c5601050000000900000000', 'hex');

function tag(type, size, ts) {
  const bytes = Buffer.alloc(size + 15, 0xab);
  bytes[0] = type;
  bytes.writeUIntBE(size, 1, 3);
  bytes.writeUIntBE(ts & 0xffffff, 4, 3);
  bytes[7] = ts >>> 24;
  bytes.writeUInt32BE(size + 11, size + 11);
  return { type, ts, buf: bytes };
}

test('FLV 任意拆分保留文件头、音视频、脚本、扩展时间戳和所有字节', () => {
  const tags = [tag(18, 0, 0), tag(8, 8, 10), tag(9, 65539, 0xffab1234), tag(9, 7, 0xffffffff)];
  const bytes = Buffer.concat([header, ...tags.map(t => t.buf)]);
  for (const size of [1, 2, 7, 11, 13, 17, 513, 4096, bytes.length]) {
    const headers = [], result = [];
    const splitter = new FlvTagSplitter(h => headers.push(h));
    for (let i = 0; i < bytes.length; i += size) result.push(...splitter.push(bytes.subarray(i, i + size)));
    assert.deepEqual(headers, [header]);
    assert.deepEqual(result, tags);
  }
});

test('换线时跳过重叠 tag，重置时间戳后输出仍递增', () => {
  const timeline = new FlvTimeline();
  const first = timeline.segment(), next = timeline.segment();
  assert.ok(timeline.accept(first, tag(9, 256, 8000)));
  assert.equal(timeline.accept(next, tag(9, 256, 7500)), null);
  const out = timeline.accept(next, tag(9, 256, 0));
  assert.equal(out.readUIntBE(4, 3), 8001);
});

function packet(type, ts, bytes) {
  const item = tag(type, bytes.length, ts);
  item.buf.set(bytes, 11);
  return item;
}

function timestamp(buf) {
  return buf[7] * 0x1000000 + buf.readUIntBE(4, 3);
}

function huyaMetadata(height = 544, width = 960) {
  function field(name, n) {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(n);
    return Buffer.concat([Buffer.from([0, name.length]), Buffer.from(name), Buffer.from([0]), bytes]);
  }
  return packet(18, 0, Buffer.concat([
    Buffer.from('\x02\x00\x0aonMetaData\x08\x00\x00\x00\x03', 'latin1'),
    field('width', width), field('height', height), field('framerate', 24), Buffer.from([0, 0, 9]),
  ])).buf;
}

const avc = (ts, cts = 0) => packet(9, ts, [0x27, 1, 0, 0, cts, 1, 2, 3]).buf;

// 解码顺序与显示顺序不同，模拟虎牙 1080p 的 33/17/17/33 ms 局部间隔。
function reorderedVideo() {
  return [
    avc(250, 233), avc(383, 67), packet(8, 400, [0xaf, 1, 0x21]).buf,
    avc(417, 83), avc(500, 50), avc(517), avc(560, 40),
  ];
}

test('虎牙 1080p 仅调整重排帧显示偏移，保持音频、解码时间和载荷', () => {
  const clock = HuyaFrameClock.fromMetadata(huyaMetadata(1080, 1920), '4000');
  const input = reorderedVideo();
  const original = input.map(b => Buffer.from(b));
  input.forEach(b => clock.observe(b));
  const output = input.map(b => clock.write(b));
  assert.deepEqual(input, original);
  const pts = [];
  for (const [i, b] of output.entries()) {
    if (i !== 0 && i !== 5) assert.equal(b, input[i]);
    if (b[0] !== 9) continue;
    assert.deepEqual(b.subarray(0, 13), input[i].subarray(0, 13));
    assert.deepEqual(b.subarray(16), input[i].subarray(16));
    pts.push(timestamp(b) + b.readIntBE(13, 3));
  }
  assert.deepEqual(pts.sort((a, b) => a - b), [450, 475, 500, 525, 550, 600]);
});

test('1080p 切换重排方式后仍按显示顺序校正，非零尾帧偏移保留', () => {
  const clock = HuyaFrameClock.fromMetadata(huyaMetadata(1080, 1920), '4000');
  const input = [avc(350, 150), avc(383, 67), avc(450, 33), avc(483, 67), avc(500, 17), avc(560, 40)];
  input.forEach(b => clock.observe(b));
  assert.deepEqual(input.map(b => clock.write(b).readIntBE(13, 3)), [150, 67, 25, 67, 25, 40]);
});

test('相邻两组短帧不能同时挤压共享间隔，连续处理不积累偏差', () => {
  const clock = HuyaFrameClock.fromMetadata(huyaMetadata(1080, 1920), '4000');
  const frames = [
    avc(250, 233), avc(383, 67), avc(417, 83), avc(450, 117),
    avc(500, 50), avc(517), avc(584), avc(600, 17), avc(650, 67),
  ];
  frames.forEach(b => clock.observe(b));
  const pts = frames.map(b => timestamp(b) + clock.write(b).readIntBE(13, 3)).sort((a, b) => a - b);
  assert.deepEqual(pts, [450, 475, 500, 525, 550, 567, 584, 617, 717]);
});

test('1080p 仅在相邻帧齐全时校正，配置变化、提前输出、异常偏移和常规帧率不改', () => {
  const make = () => HuyaFrameClock.fromMetadata(huyaMetadata(1080, 1920), '4000');
  assert.equal(HuyaFrameClock.fromMetadata(huyaMetadata(1080, 1280), '4000'), null);
  assert.equal(HuyaFrameClock.fromMetadata(huyaMetadata(1080, 1920), '0'), null);
  const incomplete = make();
  for (const b of reorderedVideo()) {
    incomplete.observe(b);
    assert.equal(incomplete.write(b), b);
  }
  const changed = reorderedVideo();
  changed.splice(3, 0, packet(9, 415, [0x17, 0, 0, 0, 0, 1]).buf);
  const negative = reorderedVideo();
  negative[3].writeIntBE(-1, 13, 3);
  const plain = [450, 483, 500, 517, 550, 600].map(t => avc(t));
  for (const frames of [changed, negative, plain, ...[24, 30, 60].map(fps =>
    Array.from({ length: 120 }, (_, i) => avc(Math.round(i * 1000 / fps), 67)))]) {
    const clock = make();
    frames.forEach(b => clock.observe(b));
    for (const b of frames) assert.equal(clock.write(b), b);
  }
});

test('虎牙 544p 实测 30 fps 长短帧校正不改音频、负载及相邻顺序，误差不累积', () => {
  const clock = HuyaFrameClock.fromMetadata(huyaMetadata());
  const origin = 0xffffff - 2000;
  const packets = [];
  for (let i = 0; i < 600; i++) {
    packets.push(avc(origin + Math.round(i * 1000 / 30) + (i % 2 ? 7 : -7)));
    packets.push(packet(8, origin + Math.round(i * 1000 / 30) + 15, [0xaf, 1, 0xff]).buf);
  }
  let changed = 0, last = -1, previous = 0;
  for (const [i, b] of packets.entries()) {
    const before = Buffer.from(b);
    const result = clock.write(b, packets[i + 1]);
    assert.deepEqual(b, before);
    assert.ok(timestamp(result) >= last);
    last = timestamp(result);
    if (b[0] === 8 || i < 60) assert.equal(result, b);
    if (b[0] === 8) continue;
    if (result !== b) changed++;
    assert.deepEqual(result.subarray(8), b.subarray(8));
    assert.ok(Math.abs(last - timestamp(b)) <= 10);
    if (i > 80) assert.ok(last - previous >= 30 && last - previous <= 37);
    previous = last;
  }
  assert.ok(changed > 500);
});

test('尺寸不符、非目标帧率、稳定 30 fps、非零合成偏移及非 AVC 均原样通过', () => {
  assert.equal(HuyaFrameClock.fromMetadata(huyaMetadata(540)), null);
  assert.equal(HuyaFrameClock.fromMetadata(Buffer.from('onMetaData')), null);
  for (const fps of [24, 25, 30, 50, 60]) {
    const clock = HuyaFrameClock.fromMetadata(huyaMetadata());
    for (let i = 0; i < 180; i++) {
      const buf = avc(Math.round(i * 1000 / fps));
      assert.equal(clock.write(buf, avc(timestamp(buf) + 50)), buf);
    }
  }
  const clock = HuyaFrameClock.fromMetadata(huyaMetadata());
  for (let i = 0; i < 100; i++) {
    const t = Math.round(i * 1000 / 30) + (i % 2 ? 8 : 0);
    for (const b of [avc(t, 4), packet(9, t, [0x2c, 1, 0, 0, 0, 1]).buf]) {
      assert.equal(clock.write(b, avc(t + 20)), b);
    }
  }
});

test('校正受相邻音频时间限制，跳点、重发配置和重建连接后重新观察', () => {
  const clock = HuyaFrameClock.fromMetadata(huyaMetadata());
  for (let i = 0; i < 40; i++) {
    const b = avc(Math.round(i * 1000 / 30) + (i % 2 ? 8 : -8) + 1000);
    clock.write(b, avc(timestamp(b) + 16));
  }
  const audio = ts => packet(8, ts, [0xaf, 1, 1]).buf;
  assert.equal(timestamp(clock.write(avc(2325), audio(2327))), 2327);
  clock.write(audio(2372));
  assert.equal(timestamp(clock.write(avc(2375), audio(2395))), 2372);
  for (const b of [avc(6000), avc(6042), packet(9, 6042, [0x17, 0, 0, 0, 0, 1]).buf, avc(6061)]) {
    assert.equal(clock.write(b), b);
  }
  assert.equal(clock.active, false);
  assert.equal(HuyaFrameClock.fromMetadata(huyaMetadata()).active, false);
});

test('虎牙 544p 已过滤的重叠视频不能推进时钟，后续新帧保持原时间', () => {
  const timeline = new FlvTimeline();
  const seg = timeline.segment();
  const video = n => packet(9, 1000 + Math.round(n * 1000 / 24), [0x27, 1, 0, 0, 0, 1]);
  for (let i = 0; i <= 133; i++) assert.ok(timeline.accept(seg, video(i)));
  const last = timeline.lastOut;
  for (let i = 0; i < 133; i++) assert.equal(timeline.accept(seg, video(i)), null);
  assert.equal(timeline.lastOut, last);
  assert.equal(timeline.dropped, 133);
  const next = video(134);
  assert.equal(timeline.accept(seg, next), next.buf);
});

test('代理按平台、尺寸和画质隔离时钟，544p 时间递增，1080p 保持解码时间', async t => {
  const frames = Array.from({ length: 90 }, (_, i) => avc(
    1000 + Math.round(i * 1000 / 30) + (i % 2 ? 8 : -8)
  ));
  const small = [header, huyaMetadata(), ...frames];
  const hd = [header, huyaMetadata(1080, 1920), ...reorderedVideo()];
  let input;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.concat(input)); },
  })));
  for (const [platform, tier, source] of [
    ['huya', '0', small], ['douyu', '0', small],
    ['huya', '4000', hd], ['huya', '0', hd], ['douyu', '4000', hd],
  ]) {
    input = source;
    const host = platform === 'huya' ? 'test.huya.com' : 'test.douyucdn.cn';
    const writes = [];
    const res = Object.assign(new EventEmitter(), {
      get() {}, set() {}, status() {}, end() {},
      write(chunk) {
        writes.push(chunk);
        if (writes.length === input.length) this.emit('complete');
        return true;
      },
    });
    const req = { headers: {}, query: { p: platform, b: tier, u: 'https://' + host + '/test.flv' } };
    const task = proxyHandler(req, res);
    try {
      await once(res, 'complete', { signal: AbortSignal.timeout(2000) });
      if (platform === 'douyu' || (input === hd && tier !== '4000')) {
        assert.deepEqual(writes, input);
      } else if (input === hd) {
        assert.equal(writes[2].readIntBE(13, 3), 225);
        assert.equal(writes[7].readIntBE(13, 3), 8);
        assert.deepEqual(writes.slice(2).map(timestamp), hd.slice(2).map(timestamp));
      } else {
        assert.deepEqual(writes.slice(0, 32), input.slice(0, 32));
        assert.notDeepEqual(writes, input);
        const output = writes.slice(2).map(timestamp);
        assert.ok(output.every((ts, i) => !i || ts > output[i - 1]));
      }
    } finally {
      res.emit('close');
      await task;
    }
  }
});

test('虎牙换线保留预热尺寸和末包后的音视频，连续帧不丢不重', t => checkRotation(t, true));
test('虎牙备用视频同时间戳但内容不符时保留原连接', t => checkRotation(t, false));

async function checkRotation(t, overlap) {
  let edge = 0;
  const audio = ts => packet(8, ts, [0xaf, 1, 0x21, 0x10]).buf;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  const feeds = [], writes = [];
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      feeds.push(controller);
      // 第二条连接随后只发视频，不再重复发送元数据。
      const media = feeds.length === 1 ? [avc(0)] : [
        avc(edge, overlap ? 0 : 1), audio(edge), avc(edge + 33), audio(edge + 44), avc(edge + 66),
      ];
      controller.enqueue(Buffer.concat([header, huyaMetadata(), ...media]));
    },
  })));
  const res = Object.assign(new EventEmitter(), {
    get() {}, set() {}, status() {}, end() {},
    write(chunk) { writes.push(chunk); return true; },
  });
  const req = { headers: {}, query: { p: 'huya', u: 'https://test.huya.com/live.flv' } };
  const task = proxyHandler(req, res);
  const tick = async ms => {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await tick(0);
    for (let i = 1; i <= 105 && feeds.length === 1; i++) {
      edge = i * 1000;
      feeds[0].enqueue(Buffer.concat([avc(edge), audio(edge)]));
      await tick(1000);
    }
    assert.equal(feeds.length, 2);
    await tick(150);
    if (!overlap) {
      await tick(1600);
      feeds[0].enqueue(avc(edge + 100));
      await tick(100);
      assert.deepEqual(writes.slice(-3), [avc(edge), audio(edge), avc(edge + 100)]);
      return;
    }
    assert.deepEqual(writes.slice(-5), [
      avc(edge), audio(edge), avc(edge + 33), audio(edge + 44), avc(edge + 66),
    ]);
    const start = writes.length;
    const frames = Array.from({ length: 90 }, (_, i) =>
      avc(edge + 100 + Math.round(i * 1000 / 30) + (i % 2 ? 7 : -7)));
    feeds[1].enqueue(Buffer.concat(frames));
    await tick(100);
    const output = writes.slice(start).map(timestamp);
    assert.equal(output.length, frames.length);
    assert.equal(output[1] - output[0], 47);
    for (let i = 40; i < output.length; i++) {
      assert.ok(Math.abs(output[i] - output[i - 1] - 33) <= 3);
    }
  } finally {
    res.emit('close');
    await task;
  }
}

test('斗鱼 FLV 秒断重连时零时间戳配置包不能把旧媒体时钟叠加到新段', () => {
  const audio = ts => packet(8, ts, [0xaf, 1, 0x21, 0x10]);
  const config = packet(8, 0, [0xaf, 0, 0x11, 0x90]);
  const base = 3600000;
  const timeline = new FlvTimeline();
  function feed(items) {
    const segment = timeline.segment();
    const bytes = Buffer.concat([header, ...items.map(t => t.buf)]);
    return new FlvTagSplitter().push(bytes).map(t => timeline.accept(segment, t)).filter(Boolean);
  }
  const first = feed([config, audio(base), audio(base + 21), audio(base + 43), audio(base + 64)]);
  const next = feed([config, audio(base + 85), audio(base + 107)]);
  assert.equal(next.length, 3);
  assert.deepEqual(next[0].subarray(11), config.buf.subarray(11));
  const last = timestamp(first.at(-1));
  assert.equal(timestamp(next[0]), last);
  assert.equal(timestamp(next[1]), last + 1);
  assert.equal(timestamp(next[2]), last + 23);
});

test('FLV 重连的脚本和视频配置不参与重叠判定，首次媒体帧锚定后保持帧间距', () => {
  for (const config of [
    packet(18, 0, [0x02]), // metadata
    packet(9, 0, [0x17, 0, 0, 0, 0]), // AVC
    packet(9, 0, [0x1c, 0, 0, 0, 0]), // HEVC
    packet(9, 0, [0x90, 0x68, 0x76, 0x63, 0x31]), // Enhanced HEVC
  ]) {
    const timeline = new FlvTimeline();
    const video = ts => packet(9, ts, [0x17, 1, 0, 0, 0]);
    timeline.accept(timeline.segment(), video(8000));
    const next = timeline.segment();
    assert.equal(timestamp(timeline.accept(next, config)), 8000);
    assert.equal(timeline.accept(next, video(7900)), null);
    assert.equal(timestamp(timeline.accept(next, video(8040))), 8001);
    assert.equal(timestamp(timeline.accept(next, video(8080))), 8041);
  }
});

test('FLV 时钟归零后，后续重连按当前时钟去重并保留带零字节的普通音频包', () => {
  const timeline = new FlvTimeline();
  const audio = ts => packet(8, ts, [0x2f, 0, 1]); // MP3 没有 AACPacketType
  timeline.accept(timeline.segment(), audio(8000));
  const reset = timeline.segment();
  assert.equal(timestamp(timeline.accept(reset, audio(0))), 8001);
  assert.equal(timestamp(timeline.accept(reset, audio(26))), 8027);
  const next = timeline.segment();
  assert.equal(timeline.accept(next, audio(26)), null);
  assert.equal(timestamp(timeline.accept(next, audio(52))), 8028);
});

// 上游按脚本依次返回指定寿命的流，脚本用完后所有建连均失败。
async function reconnect(t, lifetimes, leave = false, resolveFresh) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  let attempts = 0, ended = 0, finished = false;
  const res = Object.assign(new EventEmitter(), {
    get() {}, set() {}, status() {}, write() { return true; }, end() { ended++; },
  });
  t.mock.method(globalThis, 'fetch', async () => {
    const life = lifetimes[attempts++];
    if (life == null) {
      if (leave) setTimeout(() => res.emit('close'), 50);
      throw Error('模拟建连失败');
    }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.concat([header, tag(9, 128, 0).buf]));
        setTimeout(() => controller.close(), life);
      },
    }));
  });
  const room = t.name;
  const req = { headers: {}, query: { p: 'huya', r: room, u: 'https://test.huya.com/live.flv' } };
  const task = proxyHandler(req, res, { resolveFresh }).finally(() => { finished = true; });
  // 按步推进，给每次计时器触发后的流读取和 Promise 留出执行机会。
  for (let i = 0; !finished && i < 350; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  assert.ok(finished, '应在有限次数内停止重连');
  await task;
  assert.equal(ended, leave ? 0 : 1);
  const logs = (await fs.readFile(path.join(dir, 'proxy.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const failures = logs.filter(e => e.room === room && e.event === 'reconnect_fail');
  return { attempts, failures: failures.map(e => e.fails) };
}

test('FLV 稳定播放后断流，连续建连失败六次就结束转发', async t => {
  assert.deepEqual(await reconnect(t, [3050]), { attempts: 7, failures: [1, 2, 3, 4, 5, 6] });
});

test('FLV 秒断只统计一次，稳定恢复后重新累计失败', async t => {
  assert.deepEqual(await reconnect(t, [100, null, 3050]), { attempts: 9, failures: [2, 1, 2, 3, 4, 5, 6] });
});

test('FLV 重试等待期间离开房间，不再建连', async t => {
  assert.deepEqual(await reconnect(t, [3050], true), { attempts: 2, failures: [1] });
});

test('慢播放器写入受阻时等 drain，离开房间后终止上游', { timeout: 3500 }, async t => {
  const chunks = [header, tag(9, 128, 0).buf, tag(8, 20, 20).buf];
  const writes = [];
  let cancelled = false, upstreamSignal;
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    upstreamSignal = signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.concat(chunks)); },
      cancel() { cancelled = true; },
    }));
  });
  const res = Object.assign(new EventEmitter(), {
    get() {}, set() {}, status() {}, end() {},
    write(chunk) {
      writes.push(chunk);
      this.emit('sent');
      return writes.length > 1;
    },
  });
  const req = { headers: {}, query: { p: 'huya', u: 'https://test.huya.com/live.flv' } };
  const task = proxyHandler(req, res);
  try {
    await once(res, 'sent', { signal: AbortSignal.timeout(1000) });
    await delay(80);
    assert.equal(writes.length, 1);
    res.emit('drain');
    await once(res, 'sent', { signal: AbortSignal.timeout(1000) });
    assert.deepEqual(writes, chunks);
  } finally {
    res.emit('close');
    await task;
  }
  assert.ok(upstreamSignal.aborted && cancelled);
});

test('抖音图片按签名有效期私有缓存，过期地址不出网，非图片不缓存', async t => {
  let requests = 0;
  let type = 'image/png';
  const request = async () => {
    requests++;
    return new Response(null, { headers: { 'content-type': type } });
  };
  t.mock.method(globalThis, 'fetch', () => { throw Error('意外请求'); });
  const run = async expires => {
    const res = Object.assign(new EventEmitter(), {
      set(k, v) { this[k] = v; }, status(code) { this.code = code; return this; }, end() {},
    });
    await proxyHandler({ headers: {}, query: { p: 'douyin',
      u: 'https://mock.douyinpic.com/mock?x-expires=' + expires } }, res, { fetchPicture: request });
    return res;
  };
  assert.equal((await run(1)).code, 410);
  assert.equal(requests, 0);
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await run(now + 900))['Cache-Control'], 'private, max-age=300');
  assert.match((await run(now + 30))['Cache-Control'], /^private, max-age=(29|30)$/);
  type = 'video/mp4';
  assert.equal((await run(now + 900))['Cache-Control'], 'no-store');
});

test('抖音头像首个响应体传输不完整可恢复，快速成功不重复请求，离开页面立即停止', async t => {
  let requests = 0, fallback = 0;
  const headers = { 'content-type': 'image/jpeg', 'content-length': '3' };
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    requests++;
    if (requests === 3) return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return new Response(requests === 1 ? 'ab' : 'abc', { headers });
  });
  const opts = { fetchPicture: async () => {
    fallback++;
    return new Response('abc', { headers });
  } };
  const req = { headers: {}, query: { p: 'douyin', u: 'https://mock.douyinpic.com/avatar' } };
  const response = () => Object.assign(new Writable({
    write(chunk, _, cb) { this.text = String(chunk); cb(); },
  }), { status() { return this; }, set() {}, send() {} });
  const first = response();
  const keepAlive = setTimeout(() => {}, 5000);
  try { await proxyHandler(req, first, opts); } finally { clearTimeout(keepAlive); }
  assert.equal(first.text, 'abc');
  assert.equal(fallback, 1);
  const second = response();
  await proxyHandler(req, second, opts);
  assert.equal(second.text, 'abc');
  const closed = response();
  const task = proxyHandler(req, closed, opts);
  closed.emit('close');
  await task;
  assert.equal(fallback, 1);
});

test('目录图片只短暂私有缓存，遵守上游期限，查询签名、分段和媒体不缓存', async t => {
  let headers;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { headers }));
  async function cache(extra = {}, policy = {}, reqHeaders = {}) {
    headers = { 'content-type': 'image/jpeg', ...policy };
    const res = Object.assign(new EventEmitter(), {
      set(k, v) { this[k] = v; }, status() { return this; }, end() {},
    });
    const query = { p: 'huya', u: 'https://mock.msstatic.com/sample.jpg', img: '1', ...extra };
    await proxyHandler({ headers: reqHeaders, query }, res);
    return res['Cache-Control'];
  }
  assert.equal(await cache(), 'private, max-age=60');
  assert.equal(await cache({}, { 'cache-control': 'public, max-age=20', age: '6' }), 'private, max-age=14');
  for (const value of ['no-store', 'no-cache', 'max-age=0']) {
    assert.equal(await cache({}, { 'cache-control': value }), 'no-store');
  }
  assert.equal(await cache({ img: undefined }), 'no-store');
  assert.equal(await cache({ u: 'https://mock.msstatic.com/sample.jpg?expires=1' }), 'no-store');
  assert.equal(await cache({ r: 'mock' }), 'no-store');
  assert.equal(await cache({}, {}, { range: 'bytes=0-50' }), 'no-store');
  assert.equal(await cache({}, { 'content-type': 'video/mp4' }), 'no-store');
});

test('FLV 重新解析明确受限后停止，不再尝试旧地址', async t => {
  const restricted = async () => { throw Object.assign(Error('访问受限'), { retryable: false }); };
  assert.deepEqual(await reconnect(t, [3050], false, restricted), { attempts: 1, failures: [] });
});

test('FLV 重签超时后共享同一个在途请求，不并发堆积平台解析', async t => {
  let calls = 0, active = 0, peak = 0;
  const refresh = () => {
    calls++;
    peak = Math.max(peak, ++active);
    return new Promise(resolve => setTimeout(() => { active--; resolve(null); }, 8000));
  };
  const result = await reconnect(t, [3050], false, refresh);
  assert.equal(result.attempts, 7);
  assert.equal(peak, 1);
  assert.ok(calls <= 3);
});

test('抖音视频代理允许 douyinliving 子域并拒绝相似域名', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('#EXTM3U'));
  for (const host of ['sample.douyinliving.com', 'douyinliving.com.invalid', 'otherdouyinliving.com']) {
    const res = Object.assign(new EventEmitter(), {
      code: 200, set() {}, status(code) { this.code = code; return this; }, end() {}, send() {},
    });
    await proxyHandler({ headers: {}, query: { p: 'douyin', u: 'http://' + host + '/live.m3u8' } }, res);
    assert.equal(res.code, host === 'sample.douyinliving.com' ? 200 : 403);
  }
  assert.equal(upstream.mock.callCount(), 1);
});

test('抖音 HLS 只代理当前会话播放列表实际委托的子列表和分片', async t => {
  const { proxyURL } = await import('../server/proxy.js');
  const { invalidateSession } = await import('../server/lib/session.js');
  const master = 'https://pull-hls-f96.douyincdn.com/media/mock.m3u8';
  const edge = 'https://' + 'a'.repeat(32) + '.livehwc4.com/pull-hls-f96.douyincdn.com/media/';
  const level = edge + 'live.m3u8?test=1';
  const segment = edge + 'part.ts';
  const rejected = [
    level.replace('.com/', '.com.invalid/'), level.replace('.com/', '.com:8080/'),
    level.replace('pull-hls-f96.douyincdn.com', 'other.invalid'), edge + 'wrong.html',
  ];
  let offset = 0;
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === master) return new Response(['#EXTM3U', level, ...rejected].join('\n'));
    assert.equal(options.redirect, 'error');
    if (url === level) {
      const parts = Array.from({ length: 8 }, () => 'seg' + offset++ + '.ts');
      return new Response(['#EXTM3U', 'part.ts', ...parts].join('\n'));
    }
    assert.equal(url, segment);
    return new Response(null, { status: 204 });
  });
  async function request(link) {
    const query = Object.fromEntries(new URL(link, 'http://localhost').searchParams);
    const res = Object.assign(new EventEmitter(), {
      code: 200, set() {}, status(code) { this.code = code; return this; },
      end() {}, send(body) { this.body = body; },
    });
    await proxyHandler({ headers: {}, query }, res);
    res.emit('close');
    return res;
  }
  const link = url => proxyURL('douyin', url);
  assert.equal((await request(link(level))).code, 403);
  const [, child, ...blocked] = (await request(link(master))).body.split('\n');
  for (const path of [...blocked, link(level + 'x'), proxyURL('huya', level), link(level).split('&v=')[0]]) {
    assert.equal((await request(path)).code, 403);
  }
  assert.equal(upstream.mock.callCount(), 1);
  const [, part, oldest] = (await request(child)).body.split('\n');
  assert.equal((await request(part)).code, 204);
  for (let i = 0; i < 20; i++) assert.equal((await request(child)).code, 200);
  assert.equal((await request(oldest)).code, 403);
  invalidateSession('douyin');
  assert.equal((await request(child)).code, 410);
  assert.equal((await request(link(level))).code, 403);
});

test('虎牙被动重连跳过数秒历史突发包，配置正常输出，新媒体接续原时钟', () => {
  const timeline = new FlvTimeline();
  timeline.accept(timeline.segment(), packet(9, 30000, [0x27, 1]));
  const next = timeline.segment('huya');
  const accept = (type, ts, data) => timeline.accept(next, packet(type, ts, data));
  assert.equal(timestamp(accept(9, 0, [0x17, 0])), 30000);
  assert.equal(accept(9, 24277, [0x17, 1]), null);
  assert.equal(accept(8, 26000, [0xaf, 1]), null);
  assert.equal(accept(9, 30000, [0x27, 1]), null);
  assert.equal(timestamp(accept(9, 30016, [0x27, 1])), 30001);
  assert.equal(timestamp(accept(8, 30023, [0xaf, 1])), 30008);
});

test('虎牙去重有实际时间上限，时钟重置和其他平台不扩大去重范围', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (const [platform, ts, burst] of [['huya', 24000, true], ['huya', 0, false], ['douyin', 24000, false]]) {
    const timeline = new FlvTimeline();
    timeline.accept(timeline.segment(), tag(9, 8, 30000));
    const seg = timeline.segment(platform);
    if (burst) {
      assert.equal(timeline.accept(seg, tag(9, 8, ts)), null);
      t.mock.timers.tick(1600);
    }
    assert.equal(timestamp(timeline.accept(seg, tag(9, 8, ts + 16))), 30001);
  }
});
