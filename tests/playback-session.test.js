import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../web/playback-session.js', import.meta.url), 'utf8');
const create = runInNewContext(script + '\ncreatePlaybackSession', { AbortController });
const room = { key: 'sample', platform: 'huya' };

test('不同播放会话独立持有入口、请求与首帧状态', () => {
  const a = create(() => true);
  const b = create(() => true);
  a.markRoomSelect(room.key, 'card');
  assert.equal(b.consumeRoomSelect(room.key).origin, 'route');
  a.enter(room, a.consumeRoomSelect(room.key));
  b.enter(room);
  const first = a.begin(room.key, { fromEntry: true });
  const other = b.begin(room.key, { fromEntry: true });
  assert.equal(a.firstFrame.origin, 'card');
  a.leave();
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(a.firstFrame, null);
  assert.equal(other.controller.signal.aborted, false);
  assert.equal(b.firstFrame.origin, 'route');
  b.leave();
});

test('旧请求的完成和清理不影响下一次重连，断网可取消最新请求', () => {
  const watch = create(() => true);
  watch.enter(room);
  const first = watch.begin(room.key, { fromEntry: true });
  first.resolving();
  const second = watch.begin(room.key, { isReconnect: true });
  assert.ok(first.controller.signal.aborted);
  first.resolved(100);
  first.finish();
  assert.equal(watch.firstFrame.resolveEndAt, null);
  assert.equal(watch.firstFrame.retries, 1);
  second.resolved(200);
  assert.equal(watch.firstFrame.resolveEndAt, 200);
  assert.ok(watch.offline());
  assert.ok(second.controller.signal.aborted);
  assert.equal(watch.offline(), false);
  watch.leave();
});
