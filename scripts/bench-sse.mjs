// 离线回环基准。服务端与客户端同进程，CPU 包含收发两端。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';

const dir = await mkdtemp(path.join(tmpdir(), 'livehub-sse-'));
process.env.LIVEHUB_DATA_DIR = dir;

async function run() {
  const { CONNECTORS } = await import('../server/danmaku/hub.js');
  const { startServer } = await import('../server/index.js');
  let push, writes = 0, received = 0;
  CONNECTORS.huya = { meta: {}, connect(options) {
    push = options.onMessage;
    return { close() {} };
  } };
  const { server, port } = await startServer({ port: 0 });
  server.on('request', (_, response) => {
    const write = response.write.bind(response);
    response.write = (...args) => { writes++; return write(...args); };
  });
  try {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/danmaku/stream?platform=huya&room=bench' });
    const [client] = await once(req, 'response');
    let tail = '';
    client.setEncoding('utf8').on('data', chunk => {
      const events = (tail + chunk).split('\n\n');
      tail = events.pop();
      for (const event of events) if (event.startsWith('event: message\n')) received++;
    });
    for (let round = 0; round <= 5; round++) {
      writes = received = 0;
      const start = process.cpuUsage();
      for (let burst = 0; burst < 1000; burst++) {
        for (let i = 0; i < 50; i++) push({ user: 'test', content: '本地弹幕压力测试 ' + i });
        await setImmediate();
      }
      for (let i = 0; i < 100 && received < 50000; i++) await setTimeout(10);
      const { user, system } = process.cpuUsage(start);
      assert.equal(received, 50000);
      if (round) console.log({ round, writes, received, cpuMs: (user + system) / 1000 });
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// 独立脚本结束时不等待弹幕会话的 60 秒空闲保留期。
try {
  await run();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
