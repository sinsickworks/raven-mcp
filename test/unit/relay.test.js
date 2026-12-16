// The reference relay on this machine's loopback interface only.
import assert from 'node:assert/strict';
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
