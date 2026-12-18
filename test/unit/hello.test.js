// Two nodes in this process, each with a home of its own, paired and joined
// over real WebRTC on loopback. The node that answers can be made slow to set
// up its side of a link: its channel reaches its handlers only after a delay,
// as with a busy or slow receiver. A node sends nothing but its hello on a new
// link until the peer's hello has arrived on it; changes sent before then are
// kept and go out by themselves. While a link waits for the peer's hello,
// people and agents see it as opening, neither open nor offline. Synthetic
// text only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { BIN, ROOT as REPO, cli } from '../../scripts/cluster.js';
import { EXIT } from '../../src/judge.js';
import { connectControl } from '../../src/ipc.js';
import { Link } from '../../src/link.js';
import { RavenNode } from '../../src/node.js';
import { Store } from '../../src/store.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', 'test-results');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Every link this process answers from now on reaches its handlers this late.
let receiverDelayMs = 0;
const createAnswer = Link.prototype.createAnswer;
Link.prototype.createAnswer = function (remote) {
  const delay = receiverDelayMs;
  if (delay > 0) {
    const onDataChannel = this.pc.onDataChannel.bind(this.pc);
    Object.defineProperty(this.pc, 'onDataChannel', {
      configurable: true,
      value: callback => onDataChannel(channel => setTimeout(() => callback(channel), delay))
    });
  }
  return createAnswer.call(this, remote);
};

let dir;
let seoul;
let busan;
let agent;
let S;
let B;
let mcp;

async function startNode(label) {
  const store = new Store(path.join(dir, label));
  store.init({ label });
  return new RavenNode(store.home, { faults: new Set(), helloTimeoutMs: 3_000 }).start();
}

before(async () => {
  mkdirSync(ROOT, { recursive: true });
  dir = mkdtempSync(path.join(ROOT, 'hello-'));
  seoul = await startNode('seoul');
  busan = await startNode('busan');
  S = seoul.self.id;
  B = busan.self.id;
});

after(async () => {
  Link.prototype.createAnswer = createAnswer;
  await mcp?.close().catch(() => {});
  agent?.close();
  await seoul?.stop();
  await busan?.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const kinds = (node, kind) => node.evidence.filter(event => event.kind === kind);
const sentOf = id => kinds(seoul, 'sent').filter(event => event.change === id);
const arrivedAtBusan = () => kinds(busan, 'arrived').filter(event => !event.dup).map(event => event.change);
const text = n => `Synthetic task ${n}: rename field_${n}. ${'z'.repeat(7_800)}`;
const send = async n => agent.call('send', { to: 'busan', kind: 'task', text: text(n) });
/** seoul's link to busan whose channel is open while busan's hello has not arrived. */
const waiting = () => [...(seoul.attempts.get(B) ?? [])].find(link => link.channelOpen && link.state === 'connecting');
/** How seoul reports busan's link while the only link to it waits for busan's hello. */
const OPENING = { gen: null, state: 'down', waiting: 'peer-hello' };
const DOWN = { gen: null, state: 'down' };

/** An agent on seoul through `raven mcp`, as an MCP client starts it. */
async function mcpAgent(home) {
  const env = getDefaultEnvironment();
  delete env.RAVEN_HOME;
  const client = new Client({ name: 'hello-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, 'mcp', '--home', home], cwd: REPO, env, stderr: 'pipe' }));
  return {
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, `${name}: ${result.content?.[0]?.text}`);
      return { text: result.content.map(item => item.text ?? '').join('\n'), data: result.structuredContent };
    },
    close: () => client.close()
  };
}

async function reconnect() {
  const offer = await seoul.connect('busan');
  const attempt = [...seoul.attempts.get(B)].at(-1);
  const answer = await busan.accept(offer.code);
  await seoul.accept(answer.code);
  return attempt;
}

test('changes sent while a new link waits for the peer\'s hello are kept, then go out by themselves, in order', { timeout: 60_000 }, async () => {
  receiverDelayMs = 1_000;
  const { code } = await seoul.invite();
  const reply = await busan.accept(code);
  await seoul.accept(reply.code);
  agent = await connectControl(seoul.home, 'agent');

  const ids = [];
  for (let n = 1; n <= 10; n += 1) {
    const result = await send(n);
    assert.equal(result.state, 'queued', `change ${n} is kept while the link is being set up`);
    ids.push(result.id);
  }
  // The channel is open on seoul's side, its hello is out, busan's handlers are not attached.
  await until(waiting, 'seoul to wait for busan\'s hello');
  assert.deepEqual(seoul.peerList()[0].link, OPENING, 'shown as opening: not open before the hello, and not offline');
  for (let n = 11; n <= 30; n += 1) {
    const result = await send(n);
    assert.deepEqual([result.state, result.waiting], ['queued', 'peer-hello'], `change ${n} is kept while seoul waits for the hello`);
    assert.match(result.note, /^The link to busan is opening/);
    ids.push(result.id);
  }
  assert.deepEqual((await agent.call('status')).peers[0].link, OPENING);
  const stored = readFileSync(path.join(seoul.home, 'changes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).id);
  assert.deepEqual(stored, ids, 'every body is on disk before anything goes out');
  assert.deepEqual(kinds(seoul, 'sent'), []);

  // Nothing more is called: they go out once busan's hello arrives.
  await until(() => arrivedAtBusan().length >= ids.length, 'every change to arrive at busan');
  assert.deepEqual(arrivedAtBusan(), ids, 'they arrive in the order they were sent');
  const [open] = kinds(seoul, 'link-open');
  assert.equal(open.link, 1);
  const sent = kinds(seoul, 'sent');
  assert.deepEqual(sent.map(event => event.change), ids);
  assert.ok(sent.every(event => event.n > open.n && event.link === 1), 'nothing is sent before the link is open');
  assert.deepEqual(seoul.peerList()[0].link, { gen: 1, state: 'open' });
});

test('a peer that does not say hello in time: the link shows as opening, then down; what was queued stays queued, and the next reconnect delivers it', { timeout: 60_000 }, async () => {
  seoul.links.get(B).close('test-drop');
  await until(() => busan.links.get(S)?.state !== 'open', 'busan to see the link down');
  const kept = await send(31);
  assert.deepEqual([kept.state, kept.waiting], ['queued', undefined]);
  assert.match(kept.note, /^busan is not connected now/);
  assert.deepEqual(seoul.peerList()[0].link, DOWN);
  mcp = await mcpAgent(seoul.home);

  receiverDelayMs = 6_000;
  const opensBefore = kinds(seoul, 'link-open').length;
  const attempt = await reconnect();
  const closed = once(attempt, 'close');
  await until(waiting, 'seoul to wait for busan\'s hello');
  // What a person and an agent see while it waits, through the CLI and MCP.
  const [peers, status, report, mcpStatus, mcpSend] = await Promise.all([
    cli(['peers', '--home', seoul.home]),
    cli(['status', '--home', seoul.home]),
    cli(['delivery', '--home', seoul.home, '--id', kept.id]),
    mcp.call('status'),
    mcp.call('send', { to: 'busan', text: 'Synthetic note sent while the link is opening.' })
  ]);
  assert.equal(attempt.state, 'connecting', 'all of them answered while seoul was still waiting');
  assert.deepEqual(seoul.peerList()[0].link, OPENING);
  assert.equal(peers.code, EXIT.pass);
  assert.match(peers.stdout, /^busan +link opening /m);
  assert.match(peers.stdout, /^The link to busan is opening: it is up and waits for busan's node to say it is ready\./m);
  assert.doesNotMatch(peers.stdout, /link down/);
  assert.match(status.stdout, /^peers: busan \(link opening\)$/m);
  assert.equal(report.code, EXIT.pending);
  assert.match(report.stdout, new RegExp(`${kept.id} +link - +link opening`));
  assert.match(report.stdout, /waiting: the link to busan is opening; it is sent once busan's node is ready/);
  assert.match(mcpStatus.text, /Peers: busan: link opening\b/);
  assert.match(mcpStatus.text, /The link to busan is opening/);
  assert.deepEqual(mcpStatus.data.peers[0].link, OPENING);
  assert.deepEqual([mcpSend.data.state, mcpSend.data.waiting], ['queued', 'peer-hello']);
  assert.match(mcpSend.text, /the link to busan is opening and waits for busan's node to be ready/);

  const [reason, wasOpen] = await closed;
  assert.deepEqual([reason, wasOpen], ['hello-timeout', false]);
  assert.equal(seoul.links.get(B), undefined);
  // Down again, and said so as before: nothing is opening any more.
  assert.deepEqual(seoul.peerList()[0].link, DOWN);
  const [peersAfter, mcpAfter] = await Promise.all([cli(['peers', '--home', seoul.home]), mcp.call('status')]);
  assert.match(peersAfter.stdout, /^busan +link down /m);
  assert.doesNotMatch(peersAfter.stdout, /opening/);
  assert.match(mcpAfter.text, /Peers: busan: link down\b/);
  assert.doesNotMatch(mcpAfter.text, /opening/);
  const offline = await mcp.call('send', { to: 'busan', text: 'Synthetic note sent while busan is down.' });
  assert.deepEqual([offline.data.state, offline.data.waiting], ['queued', undefined]);
  assert.match(offline.text, /busan is not connected now/);
  assert.equal(kinds(seoul, 'link-open').length, opensBefore, 'no link was opened');
  assert.deepEqual(sentOf(kept.id), [], 'still queued, not sent');
  assert.ok(!arrivedAtBusan().includes(kept.id));
  const delivery = (await agent.call('delivery', { id: kept.id })).deliveries[0];
  assert.deepEqual([delivery.status, delivery.verdict], ['pending', 'queued']);
  assert.deepEqual(delivery.link.now, DOWN);
  await until(() => busan.links.get(S)?.state !== 'open'
    && ![...(busan.attempts.get(S) ?? [])].some(link => link.state !== 'closed'), 'busan to drop its side');

  receiverDelayMs = 0;
  await reconnect();
  const link = await until(() => (seoul.links.get(B)?.state === 'open' ? seoul.links.get(B) : null), 'the new link');
  await until(() => [kept.id, mcpSend.data.id, offline.data.id].every(id => arrivedAtBusan().includes(id)), 'the three kept changes to arrive');
  assert.deepEqual(sentOf(kept.id).map(event => event.link), [link.gen]);
  assert.deepEqual(seoul.peerList()[0].link, { gen: link.gen, state: 'open' });
});

test('a reconnect while a link is open: sends use the open link until the new one is open, then the new one', { timeout: 60_000 }, async () => {
  const old = seoul.links.get(B);
  assert.equal(old.state, 'open');
  receiverDelayMs = 800;
  const attempt = await reconnect();
  await until(() => attempt.channelOpen && attempt.state === 'connecting', 'the new link to wait for busan\'s hello');
  assert.deepEqual(seoul.peerList()[0].link, { gen: old.gen, state: 'open' }, 'the open link is shown, not the one opening behind it');
  const during = await send(32);
  assert.deepEqual([during.state, during.link], ['sent', old.gen], 'sent on the link that is open');

  await until(() => seoul.links.get(B) === attempt && attempt.state === 'open', 'the new link to open');
  // Closed here when the new link opened, or a moment earlier by busan, whose side of the new link opened first.
  assert.equal(old.state, 'closed');
  assert.match(old.closeReason, /^(superseded|channel-closed|connection-)/);
  assert.ok(attempt.gen > old.gen);
  const afterwards = await send(33);
  assert.deepEqual([afterwards.state, afterwards.link], ['sent', attempt.gen]);
  await until(() => [during.id, afterwards.id].every(id => arrivedAtBusan().includes(id)), 'both to arrive');
  for (const id of [during.id, afterwards.id]) assert.equal(arrivedAtBusan().filter(item => item === id).length, 1, `${id} arrived once`);
});

test('each side said hello once per link and refused nothing', () => {
  for (const node of [seoul, busan]) {
    const hellos = node.evidence.filter(event => event.kind === 'peer-session' && event.event === 'hello');
    assert.equal(hellos.length, kinds(node, 'link-open').length, `${node.self.label}: one peer hello per open link`);
    assert.deepEqual(kinds(node, 'frame-rejected'), [], `${node.self.label}: no frame was refused`);
    assert.deepEqual(kinds(node, 'internal-error'), [], `${node.self.label}: no internal error`);
  }
});
