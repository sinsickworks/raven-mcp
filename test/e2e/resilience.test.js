// Peers that go away: offline, a lost receipt, a node restart. Reconnection is
// by hand here (codes, no relay); the relay test covers automatic reconnection.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { delivery, fixedSession, linkState, settle, task, testCluster, untilUnread, untilVerdict } from '../helpers/e2e.js';

let cluster;
let seoul;
let busan;
let a;

before(async () => {
  cluster = testCluster('resilience');
  seoul = await cluster.node('seoul');
  busan = await cluster.node('busan');
  await cluster.pair(seoul, busan);
  a = await seoul.agent();
});

after(() => cluster.close());

test('a peer that is offline is pending, never failed, and gets the change after a manual reconnect', async () => {
  await busan.stop();
  await settle(async () => (await linkState(seoul, 'busan'))?.state === 'down', 'seoul to see the link down');
  const sent = await a.must('send', task(1));
  assert.equal(sent.data.state, 'queued');
  assert.match(sent.text, /not connected now/);

  const d = await delivery(a, 'seoul#1');
  assert.deepEqual([d.status, d.verdict], ['pending', 'queued']);
  const cli = await seoul.cli(['delivery', '--id', 'seoul#1']);
  assert.equal(cli.code, 2, 'exit code 2 means pending');
  assert.match(cli.stdout, /waiting: busan is not connected; it is sent when the link is back/);
  assert.doesNotMatch(cli.stdout, /✗/);

  await busan.start();
  const link = await cluster.reconnect(seoul, busan);
  assert.ok(link.gen >= 2);
  const arrived = await untilVerdict(a, 'seoul#1', 'arrived-awaiting-read');
  assert.equal(arrived.link.sent, link.gen);
  const b = await busan.agent();
  assert.deepEqual(await fixedSession(b), ['seoul#1']);
  assert.equal((await untilVerdict(a, 'seoul#1', 'applied')).status, 'pass');
  await b.close();
});

test('a lost arrival receipt: pending, then resent after the restart; the duplicate is skipped and applied once', async () => {
  await busan.restart({ faults: 'drop-receipts' });
  const lossy = await cluster.reconnect(seoul, busan);
  const sent = await a.must('send', task(2));
  assert.equal(sent.data.state, 'sent');
  await untilUnread(busan, 1);
  await new Promise(resolve => setTimeout(resolve, 500));
  const waiting = await delivery(a, 'seoul#2');
  assert.deepEqual([waiting.status, waiting.verdict], ['pending', 'awaiting-arrival']);
  assert.deepEqual(waiting.notConcluded, ['transport-loss-no-receipt-yet']);
  assert.equal(waiting.link.sent, lossy.gen);

  await busan.restart();
  const link = await cluster.reconnect(seoul, busan);
  const d = await untilVerdict(a, 'seoul#2', 'arrived-awaiting-read');
  assert.equal(d.counts.sent, 2, 'sent again on the new link');
  assert.equal(d.counts.duplicatesSkipped, 1);
  assert.deepEqual(d.evidence.find(f => f.fact === 'sent').links, [lossy.gen, link.gen]);

  const b = await busan.agent();
  assert.deepEqual(await fixedSession(b), ['seoul#2'], 'the agent is given the change once');
  const done = await untilVerdict(a, 'seoul#2', 'applied');
  assert.deepEqual([done.counts.arrived, done.counts.duplicatesSkipped, done.counts.applied], [1, 1, 1]);
  await b.close();
});

test('a node restart ends the agent session, returns what it read but did not handle, and the agent gets a new session', async () => {
  const b = await busan.agent();
  await a.must('send', task(3));
  await untilUnread(busan, 1);
  assert.deepEqual((await b.must('inbox')).data.changes.map(change => change.id), ['seoul#3']);
  await untilVerdict(a, 'seoul#3', 'read-awaiting-outcome');

  await busan.restart();
  await cluster.reconnect(seoul, busan);
  const back = await untilVerdict(a, 'seoul#3', 'arrived-awaiting-read');
  assert.ok(back.evidence.some(f => f.fact === 'returned'), 'the sender sees it went back to unread');

  const again = await b.must('inbox');
  assert.match(again.text, /new agent session/);
  assert.deepEqual(again.data.changes.map(change => change.id), ['seoul#3']);
  await b.must('apply', { id: 'seoul#3' });
  await b.must('checkpoint');
  assert.equal((await untilVerdict(a, 'seoul#3', 'applied')).status, 'pass');
  await b.close();
});

test('a durable body without its arrival record survives restart and redelivery once', async () => {
  await busan.stop();
  await settle(async () => (await linkState(seoul, 'busan'))?.state === 'down', 'offline');
  const { id } = (await a.must('send', task(4))).data;
  // Reconstruct a stop between the two appends using only this test node's files.
  const file = path.join(busan.home, 'changes.jsonl');
  const prior = JSON.parse(readFileSync(file, 'utf8').split('\n')[0]);
  const saved = { ...prior, ...task(4), id, seq: 4, received: Date.now() };
  appendFileSync(file, JSON.stringify(saved) + '\n');
  appendFileSync(path.join(busan.home, 'evidence.jsonl'), '{"kind":"arri');
  await busan.start();
  await untilUnread(busan, 1);
  await cluster.reconnect(seoul, busan);
  const b = await busan.agent();
  assert.deepEqual(await fixedSession(b), [id]);
  assert.equal((await untilVerdict(a, id, 'applied')).counts.applied, 1);
  await b.close();
  await busan.restart();
  await untilUnread(busan, 0);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').filter(s => JSON.parse(s).id === id).length, 1);
});
