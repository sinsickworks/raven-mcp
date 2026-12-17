import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDelivery, formatReport, formatWhy } from '../../src/format.js';
import { before, judge, whyNotApplied } from '../../src/judge.js';
import { BUSAN, SEOUL, scenario } from '../helpers/view.js';

const one = (s, id = 'seoul#1', now) => judge(s.view(now), { id }).deliveries[0];

/** A view from a fixed list of facts: `n` is the local order, `ref` the peer's own. */
function facts(list) {
  const changes = new Map([['seoul#1', { id: 'seoul#1', dir: 'out', peer: BUSAN, seq: 1, kind: 'task', text: 'synthetic', refs: [], at: 1 }]]);
  const evidence = [
    { n: 1, at: 1, kind: 'queued', change: 'seoul#1', peer: BUSAN, session: 1 },
    { n: 2, at: 2, kind: 'sent', change: 'seoul#1', peer: BUSAN, link: 1 },
    ...list.map((fact, i) => ({ n: i + 3, at: i + 3, peer: BUSAN, ...fact }))
  ];
  return {
    self: { id: SEOUL, label: 'seoul' },
    peers: new Map([[BUSAN, { id: BUSAN, label: 'busan' }]]),
    changes,
    evidence,
    links: new Map([[BUSAN, { gen: 1, state: 'open' }]]),
    now: 10_000
  };
}
const receipt = (stage, fields) => ({ kind: 'receipt', change: 'seoul#1', stage, session: null, dup: false, reason: null, via: 'sync', link: null, ...fields });
const verdictOf = view => {
  const d = judge(view, { id: 'seoul#1' }).deliveries[0];
  return `${d.status}/${d.verdict}`;
};

test('applied once, or skipped with a reason, passes', () => {
  const s = scenario().send(1).arrived(1).session(1, 'start').session(1, 'inbox').read(1, 1).applied(1, 1).send(2).arrived(2).read(2, 1).skipped(2, 1, 'superseded');
  const report = judge(s.view());
  assert.deepEqual(report.deliveries.map(d => [d.id, d.status, d.verdict]), [['seoul#1', 'pass', 'applied'], ['seoul#2', 'pass', 'skipped']]);
  assert.equal(report.status, 'pass');
});

test('a change applied twice fails', () => {
  const d = one(scenario().send(1).arrived(1).read(1, 1).applied(1, 1).applied(1, 2));
  assert.equal(d.status, 'fail');
  assert.equal(d.verdict, 'applied-more-than-once');
  assert.equal(d.counts.applied, 2);
});

test('read and left unhandled at the checkpoint fails as read-not-handled', () => {
  const d = one(scenario().send(1).arrived(1).session(1, 'inbox').read(1, 1).checkpoint(1, { unhandled: [1] }));
  assert.equal(d.verdict, 'read-not-handled');
  assert.deepEqual(d.checkpoint, { session: 1, listed: 'unhandled' });
});

test('the session-restart bug: unread at the checkpoint of a session that never read its inbox', () => {
  const s = scenario()
    .send(1).arrived(1).session(1, 'start').session(1, 'inbox').read(1, 1).applied(1, 1).session(1, 'end')
    .send(2).arrived(2).session(2, 'start').checkpoint(2, { unread: [2] });
  const d = one(s, 'seoul#2');
  assert.equal(d.status, 'fail');
  assert.equal(d.verdict, 'unread-at-checkpoint');
  assert.deepEqual(d.cause, { code: 'session-not-reading', session: 2, readIn: 1 });
  assert.deepEqual(d.notConcluded, ['transport-loss-arrival-confirmed']);
  assert.ok(d.evidence.some(f => f.fact === 'peer-session-started' && f.session === 2));
  assert.deepEqual(d.evidence.find(f => f.fact === 'peer-inbox-reads').sessions, [1]);
  assert.equal(formatDelivery(d, 'seoul'), [
    'seoul → busan   seoul#2   link 1   connected',
    '        sent ✓   arrived ✓   read 0   applied 0   at busan\'s checkpoint',
    '        ✗ busan\'s agent marked its inbox handled while this was still unread',
    '          cause: busan\'s agent read its inbox in session 1, but session 2 never did',
    '        not concluded: transport loss: busan\'s node confirmed the arrival'
  ].join('\n'));
  assert.match(formatDelivery(d, 'seoul', { ascii: true }), /seoul -> busan .*\n.*sent ok   arrived ok/);
});

test('other causes: inbox never read, or the change arrived after the last read', () => {
  const never = one(scenario().send(1).arrived(1).session(1, 'start').checkpoint(1, { unread: [1] }));
  assert.deepEqual(never.cause, { code: 'inbox-never-read', session: 1 });
  const late = one(scenario().send(1).session(3, 'inbox').arrived(1).checkpoint(3, { unread: [1] }));
  assert.deepEqual(late.cause, { code: 'arrived-after-last-read', session: 3 });
});

test('read in a session that ended without an outcome goes back to unread and is judged at the next checkpoint', () => {
  const s = scenario().send(1).arrived(1).session(1, 'inbox').read(1, 1).returned(1, 1).session(1, 'end');
  assert.equal(one(s).verdict, 'arrived-awaiting-read');
  s.session(2, 'start').checkpoint(2, { unread: [1] });
  const d = one(s);
  assert.equal(d.verdict, 'unread-at-checkpoint');
  assert.equal(d.cause.code, 'session-not-reading');
  assert.deepEqual(d.evidence.find(f => f.fact === 'returned').sessions, [1]);
});

test('a later read and apply settles an earlier unread checkpoint, with a note', () => {
  const s = scenario().send(1).arrived(1).session(1, 'inbox').session(2, 'start').checkpoint(2, { unread: [1] });
  assert.equal(one(s).status, 'fail');
  s.session(3, 'inbox').read(1, 3).applied(1, 3).checkpoint(3);
  const d = one(s);
  assert.equal(d.status, 'pass');
  assert.deepEqual(d.warnings, [{ code: 'was-open-at-checkpoint', session: 2, listed: 'unread' }]);
});

test('waiting is never failure, however long it takes', () => {
  const month = 30 * 24 * 3600 * 1000;
  const s = scenario().send(1).send(2, { sent: false }).send(3).arrived(3).send(4).arrived(4).read(4, 1).linkClosed(1);
  s.links.set(BUSAN, null);
  const report = judge(s.view(Date.now() + month));
  assert.deepEqual(report.deliveries.map(d => [d.id, d.status, d.verdict]), [
    ['seoul#1', 'pending', 'awaiting-arrival'],
    ['seoul#2', 'pending', 'queued'],
    ['seoul#3', 'pending', 'arrived-awaiting-read'],
    ['seoul#4', 'pending', 'read-awaiting-outcome']
  ]);
  assert.equal(report.status, 'pending');
  const lost = report.deliveries[0];
  assert.deepEqual(lost.notConcluded, ['transport-loss-no-receipt-yet']);
  assert.deepEqual(lost.evidence.find(f => f.fact === 'no-arrival-receipt'), { fact: 'no-arrival-receipt', linkClosedSince: true, linkNow: 'down' });
  assert.match(formatDelivery(lost, 'seoul'), /no arrival receipt; it is sent again when the link to busan is back/);
});

test('a resend that arrives twice is one arrival, one duplicate skipped, applied once', () => {
  const d = one(scenario().send(1, { link: 1 }).resend(1, 2).arrived(1, { link: 1 }).arrived(1, { link: 2, dup: true }).read(1, 2).applied(1, 2));
  assert.equal(d.status, 'pass');
  assert.deepEqual([d.counts.sent, d.counts.arrived, d.counts.duplicatesSkipped, d.counts.applied], [2, 1, 1, 1]);
  assert.match(formatDelivery(d, 'seoul'), /arrived ✓ \(\+1 duplicate skipped\)/);
});

test('a checkpoint from before the change was sent does not count', () => {
  const s = scenario().checkpoint(1).send(1).arrived(1);
  assert.equal(one(s).verdict, 'arrived-awaiting-read');
});

test('why_not_applied narrows to one peer and lists both directions', () => {
  const s = scenario()
    .send(1).arrived(1).read(1, 1).applied(1, 1)
    .linkOpen(2)
    .send(2).arrived(2).session(2, 'start').checkpoint(2, { unread: [2] });
  const why = whyNotApplied(s.view(), { peer: BUSAN });
  assert.equal(why.status, 'fail');
  assert.deepEqual(why.findings.map(d => d.id), ['seoul#2']);
  assert.deepEqual(why.passed, ['seoul#1']);
  assert.deepEqual(why.reverse, { unread: [], read: [], handled: 0 });
  const recent = whyNotApplied(s.view(), { peer: BUSAN, since: 'last_link' });
  assert.deepEqual([...recent.findings, ...recent.passed].map(d => d.id ?? d), ['seoul#2']);
  const text = formatWhy(why);
  assert.match(text, /^Why not applied · seoul → busan · all changes · link 1 connected/);
  assert.match(text, /FAIL · 1 fail · 1 pass · 0 pending$/);
  assert.match(formatReport(judge(s.view())), /^raven · sent by seoul/);
});

test('a checkpoint brings older unread and unhandled changes into a recent view', () => {
  const s = scenario()
    .send(1).arrived(1).read(1, 1).applied(1, 1)
    .send(2).arrived(2).send(3).arrived(3)
    .linkOpen(2).session(2, 'start').checkpoint(2, { unread: [2], unhandled: [3] });
  for (const since of ['last_session', 'last_link']) {
    const why = whyNotApplied(s.view(), { peer: BUSAN, since });
    assert.equal(why.status, 'fail');
    assert.deepEqual(why.findings.map(d => d.id), ['seoul#2', 'seoul#3']);
    assert.deepEqual(why.passed, []);
  }
});

test('a replayed older checkpoint is not part of the latest session', () => {
  const view = facts([
    { kind: 'peer-session', event: 'start', session: 2, ref: 10 },
    { kind: 'peer-checkpoint', session: 1, unread: ['seoul#1'], unhandled: [], ref: 8 }
  ]);
  assert.equal(whyNotApplied(view, { peer: BUSAN }).status, 'fail');
  assert.deepEqual(whyNotApplied(view, { peer: BUSAN, since: 'last_session' }).findings, []);
});

test('a lone apply receipt cannot prove that an agent read the request', () => {
  const s = scenario().send(1).arrived(1).applied(1, 1);
  const d = one(s);
  assert.equal(d.status, 'pending');
  assert.equal(d.verdict, 'applied-without-read');
  assert.match(formatDelivery(d, 'seoul'), /read receipt/i);
  const old = facts([receipt('applied', { ref: 10 }), receipt('read', { ref: 9 })]);
  assert.equal(verdictOf(old), 'pass/applied');
});

test('a peer\'s facts are ordered by its own log, even when its clock steps back', () => {
  const steppedBack = later => facts([
    receipt('arrived', { link: 1, peerAt: 1000, ref: 1 }),
    { kind: 'peer-session', session: 1, event: 'start', peerAt: 1100, ref: 2 },
    { kind: 'peer-checkpoint', session: 1, unread: ['seoul#1'], unhandled: [], peerAt: 5000, ref: 3 },
    { kind: 'peer-session', session: 2, event: 'start', peerAt: later, ref: 5 },
    receipt('read', { session: 2, peerAt: later + 10, ref: 6 }),
    { kind: 'peer-session', session: 2, event: 'inbox', peerAt: later + 10, ref: 7 }
  ]);
  assert.equal(verdictOf(steppedBack(6000)), 'pending/read-awaiting-outcome');
  assert.equal(verdictOf(steppedBack(3000)), 'pending/read-awaiting-outcome', 'read after the checkpoint in busan\'s log');

  // The cause, too: busan's log says the change arrived after its last inbox read.
  const late = facts([
    { kind: 'peer-session', session: 3, event: 'inbox', peerAt: 5000, ref: 2 },
    receipt('arrived', { link: 1, peerAt: 4000, ref: 3 }),
    { kind: 'peer-checkpoint', session: 3, unread: ['seoul#1'], unhandled: [], peerAt: 5100, ref: 4 }
  ]);
  assert.deepEqual(judge(late, { id: 'seoul#1' }).deliveries[0].cause, { code: 'arrived-after-last-read', session: 3 });
  late.evidence.find(event => event.stage === 'arrived').peerAt = null;
  assert.deepEqual(judge(late, { id: 'seoul#1' }).deliveries[0].cause, { code: 'arrived-after-last-read', session: 3 }, 'the log orders it without a time');
});

test('facts with the same timestamp are ordered by the peer\'s log, not by the order a sync replays them', () => {
  // A sync replays sessions, then receipts, then checkpoints: the local order is not the peer's.
  const readAfterCheckpoint = facts([
    { kind: 'peer-session', session: 2, event: 'inbox', peerAt: 5000, ref: 7 },
    receipt('arrived', { link: 1, peerAt: 5000, ref: 1 }),
    receipt('read', { session: 2, peerAt: 5000, ref: 6 }),
    { kind: 'peer-checkpoint', session: 1, unread: ['seoul#1'], unhandled: [], peerAt: 5000, ref: 3 }
  ]);
  assert.equal(verdictOf(readAfterCheckpoint), 'pending/read-awaiting-outcome');
  const unhandledAfterRead = facts([
    receipt('arrived', { link: 1, peerAt: 5000, ref: 1 }),
    { kind: 'peer-checkpoint', session: 1, unread: [], unhandled: ['seoul#1'], peerAt: 5000, ref: 4 },
    receipt('read', { session: 1, peerAt: 5000, ref: 3 })
  ]);
  assert.equal(verdictOf(unhandledAfterRead), 'fail/read-not-handled');
  assert.equal(before({ peer: BUSAN, ref: 2, peerAt: 5000, n: 9 }, { peer: BUSAN, ref: 3, peerAt: 5000, n: 1 }), true);
  assert.equal(before({ peer: BUSAN, ref: 3, peerAt: 1000, n: 1 }, { peer: BUSAN, ref: 2, peerAt: 9000, n: 9 }), false);
});

test('without a ref on both facts, or across peers, the peer\'s clock and then the local order decide as before', () => {
  assert.equal(before({ peerAt: 1000, n: 5 }, { peerAt: 2000, n: 1 }), true);
  assert.equal(before({ peerAt: 2000, n: 1 }, { peerAt: 1000, n: 5 }), false);
  assert.equal(before({ peerAt: 1000, n: 1 }, { peerAt: 1000, n: 2 }), true);
  assert.equal(before({ n: 1 }, { peerAt: 1000, n: 2 }), false, 'a fact without a time sorts last');
  assert.equal(before({ peer: BUSAN, ref: 9, peerAt: 1000, n: 2 }, { peer: BUSAN, peerAt: 2000, n: 1 }), true, 'one ref is not enough');
  assert.equal(before({ peer: 'x'.repeat(20), ref: 9, peerAt: 1000, n: 2 }, { peer: BUSAN, ref: 1, peerAt: 2000, n: 1 }), true, 'refs of different peers');

  const noRefs = later => facts([
    receipt('arrived', { link: 1, peerAt: 1000 }),
    { kind: 'peer-session', session: 1, event: 'start', peerAt: 1100 },
    { kind: 'peer-checkpoint', session: 1, unread: ['seoul#1'], unhandled: [], peerAt: 5000 },
    receipt('read', { session: 2, peerAt: later })
  ]);
  assert.equal(verdictOf(noRefs(6000)), 'pending/read-awaiting-outcome');
  assert.equal(verdictOf(noRefs(3000)), 'fail/unread-at-checkpoint');
});
