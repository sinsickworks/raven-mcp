// The frames a node builds from lists that can grow without bound must each
// fit in one data channel message and stay within what the receiver accepts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeFrame, checkpointFrame, frameSize, syncFrames } from '../../src/frames.js';
import { CHANGE_ID, MAX_FRAME, MAX_IDS, MAX_REFS, MAX_TEXT, SYNC_CHUNK } from '../../src/protocol.js';

const LONG = `s${'e'.repeat(31)}`;
const at = Date.UTC(2026, 11, 17, 9);
// Nine-digit sequence numbers and a 32-character label: 42-character IDs, the longest there are.
const idOf = (seq, label = LONG) => `${label}#${seq}`;
const range = (from, count, label) => Array.from({ length: count }, (_, i) => idOf(from + i, label));
const seqOf = id => Number(id.split('#')[1]);
const shuffled = list => list.map((value, i) => [(i * 7919) % list.length, value]).sort((a, b) => a[0] - b[0]).map(([, value]) => value);

/** What the receiving node checks before it uses a sync or checkpoint frame. */
function assertAccepted(frame) {
  assert.ok(frameSize(frame) <= MAX_FRAME, `a ${frame.t} frame of ${frameSize(frame)} characters`);
  const lists = frame.t === 'checkpoint' ? [frame] : frame.checkpoints ?? [];
  if (frame.t === 'sync') {
    assert.equal(Object.keys(frame).length, 2);
    for (const key of ['sessions', 'receipts', 'checkpoints']) {
      if (frame[key] !== undefined) assert.ok(frame[key].length >= 1 && frame[key].length <= SYNC_CHUNK, `${frame[key].length} ${key}`);
    }
  }
  for (const item of lists) {
    for (const key of ['unread', 'unhandled']) {
      assert.ok(item[key].length <= MAX_IDS, `${item[key].length} ${key} IDs`);
      for (const id of item[key]) assert.match(id, CHANGE_ID);
    }
  }
}

const worst = {
  sessions: Array.from({ length: 450 }, (_, i) => ({ session: 999_999_000 + i, event: 'inbox', at, ref: 999_999_000_000 + i })),
  receipts: Array.from({ length: 2600 }, (_, i) => ({
    id: idOf(900_000_000 + i), stage: 'returned', session: 999_999_999, at, ref: 999_999_100_000 + i, reason: `r${'x'.repeat(31)}`
  })),
  checkpoints: Array.from({ length: 60 }, (_, i) => ({
    session: 999_999_000 + i,
    unread: shuffled(range(900_000_000, 5000)),
    unhandled: range(900_010_000, 400),
    at,
    ref: 999_999_500_000 + i
  }))
};

test('worst case: every frame fits, every list is within the receiver\'s limit, and nothing throws', () => {
  const frames = syncFrames(worst);
  for (const frame of frames) assertAccepted(frame);
  const all = key => frames.flatMap(frame => frame[key] ?? []);
  assert.deepEqual(all('sessions'), worst.sessions.slice(-400), 'the latest 400 sessions, in order');
  assert.deepEqual(all('receipts'), worst.receipts.slice(-2000), 'the latest 2,000 receipts, in order');
  const checkpoints = all('checkpoints');
  assert.deepEqual(checkpoints.map(item => item.ref), worst.checkpoints.slice(-50).map(item => item.ref), 'the latest 50 checkpoints, in order');
  for (const item of checkpoints) assert.ok(item.unread.length > 1000, `${item.unread.length} unread kept`);
  assert.ok(frames.length >= 60, `${frames.length} frames`);

  const live = checkpointFrame({ session: 999_999_999, unread: worst.checkpoints[0].unread, unhandled: worst.checkpoints[0].unhandled, at, ref: 999_999_999_999 });
  assertAccepted(live);
  assert.ok(frameSize(live) > MAX_FRAME - 64, 'it uses the room there is');

  const change = changeFrame({ id: idOf(999_999_999), seq: 999_999_999, kind: `k${'x'.repeat(23)}`, text: '\u0001'.repeat(MAX_TEXT), refs: range(999_999_000, MAX_REFS), at });
  assert.ok(frameSize(change) <= MAX_FRAME, `a change frame of ${frameSize(change)} characters`);
});

test('a checkpoint cut to fit keeps the oldest changes, lowest sequence number first, and only those', () => {
  const unread = range(900_000_001, 3000).filter((_, i) => i % 3);
  const unhandled = range(900_000_001, 3000).filter((_, i) => !(i % 3));
  const frame = checkpointFrame({ session: 7, unread: shuffled(unread), unhandled: shuffled(unhandled), at, ref: 99 });
  assertAccepted(frame);
  const kept = [...frame.unread, ...frame.unhandled].map(seqOf).sort((a, b) => a - b);
  assert.ok(kept.length > 1000 && kept.length < 3000, `${kept.length} kept`);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 900_000_001 + i), 'a prefix by sequence number');
  assert.ok(frame.unread.every(id => unread.includes(id)) && frame.unhandled.every(id => unhandled.includes(id)), 'each ID stays in its own list');
  assert.deepEqual([frame.session, frame.at, frame.ref], [7, at, 99]);

  // Short IDs: the receiver's limit cuts before the size does.
  const short = range(1, 2500, 'b');
  const capped = checkpointFrame({ session: 1, unread: shuffled(short), unhandled: [], at, ref: 1 });
  assertAccepted(capped);
  assert.deepEqual(capped.unread, short.slice(0, MAX_IDS));
  const [synced] = syncFrames({ checkpoints: [{ session: 1, unread: short, unhandled: [], at, ref: 1 }] });
  assert.deepEqual(synced.checkpoints[0].unread, short.slice(0, MAX_IDS));
});

test('nothing is lost or reordered when everything fits', () => {
  const sessions = Array.from({ length: 3 }, (_, i) => ({ session: i + 1, event: 'start', at, ref: i + 1 }));
  const receipts = Array.from({ length: 250 }, (_, i) => ({ id: idOf(i + 1, 'seoul'), stage: 'arrived', at, ref: 10 + i }));
  const checkpoints = [
    { session: 2, unread: ['seoul#3', 'seoul#1', 'seoul#2'], unhandled: ['seoul#9'], at, ref: 300 },
    { session: 3, unread: [], unhandled: [], at, ref: 301 }
  ];
  const frames = syncFrames({ sessions, receipts, checkpoints });
  assert.deepEqual(frames, [
    { t: 'sync', sessions },
    { t: 'sync', receipts: receipts.slice(0, SYNC_CHUNK) },
    { t: 'sync', receipts: receipts.slice(SYNC_CHUNK) },
    { t: 'sync', checkpoints }
  ]);
  assert.deepEqual(checkpointFrame(checkpoints[0]), { t: 'checkpoint', ...checkpoints[0] });
  assert.deepEqual(syncFrames({}), []);
});
