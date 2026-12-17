// The reference relay on this machine's loopback interface only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createIdentity, publicOf, signBytes } from '../../src/identity.js';
import { RelayClient, createRelay, relayProof, relayUrl } from '../../src/relay.js';

const busan = createIdentity('busan');
const B = publicOf(busan);
const mallory = createIdentity('mallory');
let server;
let base;
const observed = [];

before(async () => {
  server = createRelay({ ttlMs: 2000, maxBlob: 1024, observe: (id, blob) => observed.push([id, blob]) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => {
  server.closeAllConnections();
  server.close(resolve);
}));

const post = (id, blob) => fetch(`${base}/v1/box/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob }) });
function get(id, identity, { at = Date.now(), wait = 0 } = {}) {
  return fetch(`${base}/v1/box/${id}?wait=${wait}`, {
    headers: { 'x-raven-key': identity.sign.x, 'x-raven-at': String(at), 'x-raven-sig': signBytes(identity, relayProof(id, at)) }
  });
}

test('anyone can drop a blob; only the box owner can take it, once', async () => {
  assert.equal((await post(B.id, 'sealed-1')).status, 202);
  assert.equal((await get(B.id, mallory)).status, 401, 'another key cannot read the box');
  assert.equal((await get(B.id, busan, { at: Date.now() - 10 * 60 * 1000 })).status, 401, 'stale proof');
  const res = await get(B.id, busan);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).blobs, ['sealed-1']);
  assert.deepEqual((await (await get(B.id, busan)).json()).blobs, []);
  assert.deepEqual(observed.at(-1), [B.id, 'sealed-1']);
});

test('a waiting owner wakes up when a blob arrives', async () => {
  const waiting = get(B.id, busan, { wait: 5 });
  setTimeout(() => post(B.id, 'sealed-2'), 150);
  const started = Date.now();
  assert.deepEqual((await (await waiting).json()).blobs, ['sealed-2']);
  assert.ok(Date.now() - started < 4000);
});

test('blobs expire and oversized or malformed requests are refused', async () => {
  await post(B.id, 'old');
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.deepEqual((await (await get(B.id, busan)).json()).blobs, []);
  assert.equal((await post(B.id, 'x'.repeat(2048))).status, 413);
  assert.equal((await post(B.id, '')).status, 400);
  assert.equal((await fetch(`${base}/v1/box/${B.id}`, { method: 'POST', body: '{' })).status, 400);
  assert.equal((await fetch(`${base}/v1/box/not-an-id`, { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await fetch(`${base}/v1/health`)).status, 200);
});

test('the client polls its own box and hands over what arrives', async () => {
  const got = [];
  const client = new RelayClient({ url: base, identity: busan, selfId: B.id, onBlob: blob => got.push(blob) });
  client.start();
  await post(B.id, 'sealed-3');
  const until = Date.now() + 5000;
  while (!got.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
  client.stop();
  assert.deepEqual(got, ['sealed-3']);
});

test('relay URLs: https anywhere, plain http only on this machine, nothing hidden in the URL', () => {
  assert.equal(relayUrl('https://relay.example.org/'), 'https://relay.example.org');
  assert.equal(relayUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(relayUrl('http://localhost:9000/raven'), 'http://localhost:9000/raven');
  for (const bad of ['http://relay.example.org', 'ftp://relay.example.org', 'https://user:pw@relay.example.org', 'https://relay.example.org/?k=1', 'not a url', 'file:///etc/passwd']) {
    assert.throws(() => relayUrl(bad), Error, bad);
  }
});

/** A relay of its own for one test, closed afterwards. */
async function ownRelay(options) {
  const relay = createRelay(options);
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
  const at = `http://127.0.0.1:${relay.address().port}`;
  return {
    relay,
    post: (id, blob) => fetch(`${at}/v1/box/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob }) }),
    get: (id, identity, wait = 0) => {
      const now = Date.now();
      return fetch(`${at}/v1/box/${id}?wait=${wait}`, {
        headers: { 'x-raven-key': identity.sign.x, 'x-raven-at': String(now), 'x-raven-sig': signBytes(identity, relayProof(id, now)) }
      });
    },
    close: () => new Promise(resolve => {
      relay.closeAllConnections();
      relay.close(resolve);
    })
  };
}

const boxId = () => randomBytes(10).toString('hex');

test('expired mailboxes give back their slots, though nobody polls them', async t => {
  // Filling 50 boxes over HTTP can take longer than the TTL on a busy runner.
  // Move the clock across the expiry boundary only after filling the relay.
  const ttlMs = 200;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const r = await ownRelay({ ttlMs, maxBoxes: 50 });
  try {
    const first = [];
    for (let i = 0; i < 50; i += 1) first.push((await r.post(boxId(), 'x')).status);
    assert.deepEqual([...new Set(first)], [202]);
    now += ttlMs - 1;
    const full = await r.post(boxId(), 'x');
    assert.equal(full.status, 503, 'the box limit still holds while the blobs are fresh');
    assert.deepEqual(await full.json(), { error: 'full' });
    now += 1;
    assert.equal((await r.post(boxId(), 'x')).status, 202, 'a new box after every blob expired');
  } finally {
    await r.close();
  }
});

test('the bytes a relay keeps are bounded', async t => {
  const ttlMs = 300;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const r = await ownRelay({ ttlMs, maxBlob: 1024, maxBytes: 3000 });
  try {
    for (const id of [B.id, boxId(), boxId()]) assert.equal((await r.post(id, 'y'.repeat(1000))).status, 202);
    now += ttlMs - 1;
    const full = await r.post(boxId(), 'y'.repeat(1000));
    assert.equal(full.status, 503);
    assert.deepEqual(await full.json(), { error: 'full' });
    assert.equal((await r.post(B.id, 'y'.repeat(1000))).status, 503, 'an existing box too');
    assert.equal((await r.post(boxId(), 'small')).status, 503);
    now += 1;
    assert.equal((await r.post(B.id, 'y'.repeat(1000))).status, 202, 'room again once they expired');
    assert.deepEqual((await (await r.get(B.id, busan)).json()).blobs, ['y'.repeat(1000)]);
    for (let i = 0; i < 3; i += 1) assert.equal((await r.post(boxId(), 'y'.repeat(1000))).status, 202, 'taking a box frees its bytes');
  } finally {
    await r.close();
  }
});

test('a waiting owner still wakes up on a relay that sweeps', async () => {
  const r = await ownRelay({ ttlMs: 200 });
  try {
    assert.equal((await r.post(boxId(), 'expires-before-the-sweep')).status, 202);
    const waiting = r.get(B.id, busan, 4);
    // Past the first sweep, which must leave the waiter alone.
    setTimeout(() => r.post(B.id, 'sealed-4'), 1300);
    assert.deepEqual((await (await waiting).json()).blobs, ['sealed-4']);
  } finally {
    await r.close();
  }
});

test('the sweep timer neither keeps a process alive nor outlives a closed relay', async () => {
  const relayModule = new URL('../../src/relay.js', import.meta.url).href;
  const script = `
    import { createRelay } from ${JSON.stringify(relayModule)};
    const relay = createRelay({ ttlMs: 100 });
    await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
    const res = await fetch('http://127.0.0.1:' + relay.address().port + '/v1/box/' + 'a'.repeat(20), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob: 'x' })
    });
    await res.text();
    // With -e, the first argument after the script is process.argv[1].
    if (process.argv[1] === 'close') {
      await new Promise(resolve => relay.close(resolve));
    } else {
      // Still listening, with its timer running: nothing may keep the process alive.
      relay.closeIdleConnections();
      relay.unref();
    }
    console.log(res.status);
  `;
  for (const mode of ['close', 'unref']) {
    const started = Date.now();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, mode], { windowsHide: true });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { out += chunk; });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`the relay process (${mode}) did not exit by itself`)); }, 10_000);
      child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
    });
    assert.deepEqual([result.code, result.out.trim()], [0, '202'], mode);
    assert.ok(Date.now() - started < 5000, mode);
  }
});
