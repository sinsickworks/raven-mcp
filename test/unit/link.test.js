// Link: the hello each side sends on a new connection, the wait for the other
// side's hello before anything else goes out, and the data channel's own send
// queue. Two links in this process, joined over loopback with host candidates
// only. "a" makes the offer, "b" answers; b's channel reaches b's code through
// onDataChannel, which a test can hold back to play a receiver that is slow to
// set up. Synthetic frames only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';
import { EARLY_FRAMES, Link, MAX_FRAME, isHello, stopRtc } from '../../src/link.js';

after(() => stopRtc());

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, what, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Hold back b's channel for `ms` before b's handlers are attached. Returns when that happened. */
function lateReceiver(link, ms) {
  const attached = { at: null };
  const onDataChannel = link.pc.onDataChannel.bind(link.pc);
  // The native method is read-only on the prototype; an own property shadows it for this one connection.
  Object.defineProperty(link.pc, 'onDataChannel', {
    configurable: true,
    value: callback => onDataChannel(channel => setTimeout(() => {
      attached.at = performance.now();
      callback(channel);
    }, ms))
  });
  return attached;
}

async function join(a, b) {
  a.acceptAnswer(await b.createAnswer(await a.createOffer()));
}

/** Everything a link reports, in order. */
function journal(link) {
  const seen = [];
  link.on('channel-open', () => seen.push(['channel-open']));
  link.on('open', hello => seen.push(['open', hello]));
  link.on('frame', frame => seen.push(['frame', frame]));
  link.on('bad-frame', reason => seen.push(['bad-frame', reason]));
  link.on('close', (reason, wasOpen) => seen.push(['close', reason, wasOpen]));
  return seen;
}

const pad = 'y'.repeat(60_000);

async function burst(a, got) {
  // About 3.6 MB at once, far more than the channel sends before it starts queueing.
  const results = [];
  for (let i = 0; i < 60; i += 1) results.push(a.send({ t: 'test', i, pad }));
  assert.ok(JSON.stringify({ t: 'test', i: 59, pad }).length <= MAX_FRAME);
  assert.deepEqual(results.map((ok, i) => (ok ? null : i)).filter(i => i !== null), [], 'every send reports success while the link is open');
  await until(() => got.length >= 60, '60 frames', 20_000);
  assert.deepEqual(got, [...Array(60).keys()]);
}

test('a message the data channel queues counts as sent, and every one arrives in order', { timeout: 30_000 }, async () => {
  const a = new Link({ gen: 1 });
  const b = new Link({ gen: 1 });
  try {
    const opened = once(a, 'open');
    await join(a, b);
    const got = [];
    b.on('frame', frame => got.push(frame.i));
    await opened;
    await burst(a, got);
  } finally {
    a.close('test-done');
    b.close('test-done');
  }
});

test('with a receiver that sets up late, only the hello goes out before its hello comes back, and a burst then arrives in order', { timeout: 30_000 }, async () => {
  const a = new Link({ gen: 1 });
  const b = new Link({ gen: 1 });
  const attached = lateReceiver(b, 250);
  try {
    const got = [];
    b.on('frame', frame => got.push(frame.i));
    let early = null;
    a.once('channel-open', () => {
      // The channel is open here and a's hello is out, but b has not attached its handlers.
      early = { attached: attached.at, state: a.state, sent: a.send({ t: 'test', i: -1 }) };
    });
    const opened = once(a, 'open');
    const bOpened = once(b, 'open');
    await join(a, b);
    const [hello] = await opened;
    const openedAt = performance.now();
    assert.deepEqual(early, { attached: null, state: 'connecting', sent: false }, 'a frame offered before b said hello is refused');
    assert.ok(attached.at !== null && attached.at <= openedAt, 'a opens only after b attached its handlers');
    assert.ok(isHello(hello));
    assert.deepEqual((await bOpened)[0].t, 'hello');
    await burst(a, got);
  } finally {
    a.close('test-done');
    b.close('test-done');
  }
});

// Before 0.1.3 a sent as soon as its channel opened. With b's handlers a few
// milliseconds late, that burst came out of b out of order in about a third of
// the runs (WSL2 Ubuntu, Node 22; VERIFICATION.ko.md). A long delay does not
// show it: by then the whole burst is queued before b's handler is in place.
test('a burst sent as soon as the link opens arrives in order, however late within 50 ms the receiver sets up', { timeout: 60_000 }, async () => {
  for (const ms of [0, 2, 5, 10, 20, 50]) {
    const a = new Link({ gen: 1 });
    const b = new Link({ gen: 1 });
    lateReceiver(b, ms);
    try {
      const got = [];
      b.on('frame', frame => got.push(frame.i));
      const opened = once(a, 'open');
      await join(a, b);
      await opened;
      await burst(a, got).catch(error => {
        error.message = `receiver ${ms} ms late: ${error.message}`;
        throw error;
      });
    } finally {
      a.close('test-done');
      b.close('test-done');
    }
  }
});

test('a peer that does not say hello in time: the link closes without opening, and the late handler on the other side does no harm', { timeout: 30_000 }, async () => {
  const a = new Link({ gen: 1, helloTimeoutMs: 300 });
  const b = new Link({ gen: 1 });
  const attached = lateReceiver(b, 1_500);
  const seen = journal(a);
  try {
    const closed = once(a, 'close');
    await join(a, b);
    const [reason, wasOpen] = await closed;
    assert.deepEqual([reason, wasOpen, a.state], ['hello-timeout', false, 'closed']);
    assert.deepEqual(seen.map(([kind]) => kind), ['channel-open', 'close']);
    assert.equal(a.send({ t: 'test' }), false);
    // b's handlers arrive after a gave up; that must not throw or reopen a.
    await until(() => attached.at !== null, 'b\'s late handler', 5_000);
    await sleep(100);
    assert.equal(a.state, 'closed');
  } finally {
    a.close('test-done');
    b.close('test-done');
  }
});

test('frames a 0.1.2 peer sends before or right after its hello are handed over after the hello, in the order they came', { timeout: 30_000 }, async () => {
  const a = new Link({ gen: 1 });
  const raw = (link, frame) => link.channel.sendMessage(JSON.stringify(frame));
  // b plays a 0.1.2 node: frames that came in ahead of its hello, then the
  // hello, then more without waiting for a's hello.
  const b = new Link({
    gen: 1,
    hello: () => {
      for (const i of [0, 1, 2]) raw(b, { t: 'test', i });
      return { t: 'hello', session: 3, active: true, at: Date.now() };
    }
  });
  b.once('channel-open', () => { for (const i of [3, 4]) raw(b, { t: 'test', i }); });
  const seen = journal(a);
  try {
    await join(a, b);
    await until(() => seen.filter(([kind]) => kind === 'frame').length >= 5, 'five frames');
    assert.deepEqual(seen.map(([kind, value]) => (kind === 'frame' ? value.i : kind === 'open' ? `open:${value.session}` : kind)),
      ['channel-open', 'open:3', 0, 1, 2, 3, 4]);
    assert.equal(a.peerHello.session, 3);
    assert.equal(a.early.length, 0, 'nothing is left held');
  } finally {
    a.close('test-done');
    b.close('test-done');
  }
});

test('too many frames before the hello, or a malformed hello, close the link; a second hello is refused and the link stays open', { timeout: 30_000 }, async () => {
  const raw = (link, frame) => link.channel.sendMessage(JSON.stringify(frame));
  const cases = [
    [() => { for (let i = 0; i <= EARLY_FRAMES; i += 1) raw(flood, { t: 'test', i }); return { t: 'hello' }; }, 'early-frames-overflow'],
    [() => ({ t: 'hello', session: 'one' }), 'bad-hello']
  ];
  let flood;
  for (const [hello, reason] of cases) {
    const a = new Link({ gen: 1 });
    const b = new Link({ gen: 1, hello });
    flood = b;
    const seen = journal(a);
    try {
      const closed = once(a, 'close');
      await join(a, b);
      assert.deepEqual(await closed, [reason, false]);
      assert.ok(!seen.some(([kind]) => kind === 'open' || kind === 'frame'), `${reason}: never open, nothing handed over`);
      if (reason === 'bad-hello') assert.ok(seen.some(([kind, value]) => kind === 'bad-frame' && value === 'bad-hello'));
    } finally {
      a.close('test-done');
      b.close('test-done');
    }
  }

  const a = new Link({ gen: 1 });
  const b = new Link({ gen: 1 });
  const seen = journal(a);
  try {
    const opened = Promise.all([once(a, 'open'), once(b, 'open')]);
    await join(a, b);
    await opened;
    assert.throws(() => b.send({ t: 'hello' }), { code: 'hello-from-caller' });
    raw(b, { t: 'hello' });
    assert.equal(b.send({ t: 'test', i: 7 }), true);
    await until(() => seen.some(([kind]) => kind === 'frame'), 'the frame after the second hello');
    assert.deepEqual(seen.slice(-2), [['bad-frame', 'duplicate-hello'], ['frame', { t: 'test', i: 7 }]]);
    assert.equal(a.state, 'open');
  } finally {
    a.close('test-done');
    b.close('test-done');
  }
});

test('a hello is what 0.1.2 and later send; anything else is not one', () => {
  for (const frame of [
    { t: 'hello' },
    { t: 'hello', session: null, active: false, at: 1 },
    { t: 'hello', session: 12, active: true, at: Date.now() },
    { t: 'hello', session: 1, active: false, at: 5, extra: 'ignored' }
  ]) assert.ok(isHello(frame), JSON.stringify(frame));
  for (const frame of [
    null, [], 'hello', { t: 'change' },
    { t: 'hello', session: 0 }, { t: 'hello', session: 1.5 }, { t: 'hello', session: '3' }, { t: 'hello', session: 1e9 },
    { t: 'hello', active: 'yes' }, { t: 'hello', at: 'now' }, { t: 'hello', at: null }
  ]) assert.ok(!isHello(frame), JSON.stringify(frame));
});
