// Link.send and the data channel's own send queue. libdatachannel answers false
// when it queues a message behind earlier ones; the message still goes out.
// Two links in this process, joined over loopback with host candidates only.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Link, MAX_FRAME, stopRtc } from '../../src/link.js';

after(() => stopRtc());

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a message the data channel queues counts as sent, and every one arrives in order', { timeout: 30_000 }, async () => {
  const a = new Link({ gen: 1 });
  const b = new Link({ gen: 1 });
  try {
    const opened = new Promise(resolve => a.once('open', resolve));
    a.acceptAnswer(await b.createAnswer(await a.createOffer()));
    const got = [];
    b.on('frame', frame => got.push(frame.i));
    await opened;

    // About 3.6 MB at once, far more than the channel sends before it starts queueing.
    const pad = 'y'.repeat(60_000);
    const results = [];
    for (let i = 0; i < 60; i += 1) results.push(a.send({ t: 'test', i, pad }));
    assert.ok(JSON.stringify({ t: 'test', i: 59, pad }).length <= MAX_FRAME);
    assert.deepEqual(results.map((ok, i) => (ok ? null : i)).filter(i => i !== null), [], 'every send reports success while the link is open');

    for (let i = 0; i < 200 && got.length < 60; i += 1) await sleep(50);
    assert.deepEqual(got, [...Array(60).keys()]);
  } finally {
    a.close('test-done');
    b.close('test-done');
  }
});
