// Frames the node builds from lists that can grow without bound: checkpoints
// and the sync replayed on every new link. Pure functions, so their limits can
// be tested without a node. Every frame they return fits in one data channel
// message (MAX_FRAME, measured as Link.send measures it) and within what a
// receiving node accepts (SYNC_CHUNK items per key, MAX_IDS per list).

import { MAX_FRAME, MAX_IDS, SYNC_CHUNK } from './protocol.js';

// How much of its history a node replays in a sync.
const SYNC_KEEP = { sessions: 400, receipts: 2000, checkpoints: 50 };

export const frameSize = frame => JSON.stringify(frame).length;
const seqOf = id => Number(id.slice(id.lastIndexOf('#') + 1));

/**
 * The unread and unhandled lists of one checkpoint, cut to fit the frame that
 * wrap(unread, unhandled) builds. A cut keeps the oldest changes, lowest
 * sequence number first, and does nothing else: the changes left out get no
 * checkpoint evidence, so their senders see them as pending.
 */
function fitLists(unread, unhandled, wrap) {
  if (unread.length <= MAX_IDS && unhandled.length <= MAX_IDS && frameSize(wrap(unread, unhandled)) <= MAX_FRAME) return [unread, unhandled];
  const open = [...unread.map(id => [seqOf(id), id, 0]), ...unhandled.map(id => [seqOf(id), id, 1])].sort((a, b) => a[0] - b[0]);
  const lists = [[], []];
  let size = frameSize(wrap([], []));
  for (const [, id, which] of open) {
    const list = lists[which];
    const cost = JSON.stringify(id).length + (list.length ? 1 : 0);
    if (list.length >= MAX_IDS || size + cost > MAX_FRAME) break;
    list.push(id);
    size += cost;
  }
  return lists;
}

/** A change fits as it is: its text, refs and labels are bounded when the agent sends it. */
export function changeFrame(change) {
  return { t: 'change', id: change.id, seq: change.seq, kind: change.kind, text: change.text, refs: change.refs, at: change.at };
}

/** The live checkpoint frame for one peer: the changes from that peer still open. */
export function checkpointFrame({ session, unread, unhandled, at, ref }) {
  const wrap = (u, h) => ({ t: 'checkpoint', session, unread: u, unhandled: h, at, ref });
  return wrap(...fitLists(unread, unhandled, wrap));
}

/** Items into sync frames, by count and by size. An item too large even alone is left out. */
function pack(key, items) {
  const frames = [];
  const empty = frameSize({ t: 'sync', [key]: [] });
  let chunk = [];
  let size = empty;
  for (const item of items) {
    const cost = frameSize(item);
    if (empty + cost > MAX_FRAME) continue;
    if (chunk.length && (chunk.length >= SYNC_CHUNK || size + 1 + cost > MAX_FRAME)) {
      frames.push({ t: 'sync', [key]: chunk });
      chunk = [];
      size = empty;
    }
    size += cost + (chunk.length ? 1 : 0);
    chunk.push(item);
  }
  if (chunk.length) frames.push({ t: 'sync', [key]: chunk });
  return frames;
}

/**
 * What a peer should know again on every new link: the latest agent sessions,
 * receipts and checkpoints, in that order, as sync frames.
 */
export function syncFrames({ sessions = [], receipts = [], checkpoints = [] }) {
  const fitted = checkpoints.slice(-SYNC_KEEP.checkpoints).map(item => {
    const wrap = (u, h) => ({ t: 'sync', checkpoints: [{ ...item, unread: u, unhandled: h }] });
    const [unread, unhandled] = fitLists(item.unread, item.unhandled, wrap);
    return { ...item, unread, unhandled };
  });
  return [
    ...pack('sessions', sessions.slice(-SYNC_KEEP.sessions)),
    ...pack('receipts', receipts.slice(-SYNC_KEEP.receipts)),
    ...pack('checkpoints', fitted)
  ];
}
