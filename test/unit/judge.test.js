import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDelivery, formatReport, formatWhy } from '../../src/format.js';
import { judge, whyNotApplied } from '../../src/judge.js';
import { BUSAN, scenario } from '../helpers/view.js';

const one = (s, id = 'seoul#1', now) => judge(s.view(now), { id }).deliveries[0];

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
