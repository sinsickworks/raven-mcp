// The meeting place for reconnections. A relay keeps short-lived mailboxes of
// sealed blobs: anyone may drop a blob into a box, only the box's owner (who
// proves it with a signature) may take them out. Blobs are encrypted to the
// recipient and signed inside by the sender, so the relay learns neither the
// connection details nor who is talking beyond what network metadata shows.
// Changes themselves never pass through a relay.

import http from 'node:http';
import { KEY, nodeIdOf, signBytes, verifyBytes } from './identity.js';

const BOX = /^\/v1\/box\/([0-9a-f]{20})$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export const relayProof = (id, at) => Buffer.from(`raven relay get|${id}|${at}`);

/** https anywhere; plain http only to this machine (tests, local tunnels). */
export function relayUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error('The relay must be an http(s) URL.');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('The relay URL must not carry credentials, a query or a fragment.');
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) throw new Error('A relay on another machine must use https.');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The relay must be an http(s) URL.');
  return url.href.replace(/\/+$/, '');
}

function reply(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    // Read to the end even when too large, so the client gets an answer.
    req.on('end', () => (size > limit ? reject(Object.assign(new Error('too large'), { status: 413 })) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

/**
 * maxBytes bounds the blob bytes kept in all boxes together; past it, and past
 * maxBoxes, posts get 503. observe(boxId, blob) lets tests check what a relay
 * operator could see.
 */
export function createRelay({
  ttlMs = 120_000,
  maxBlob = 16 * 1024,
  maxPerBox = 32,
  maxBoxes = 10_000,
  maxBytes = 64 * 1024 * 1024,
  maxWaitS = 25,
  observe = null
} = {}) {
  const boxes = new Map();
  const waiters = new Map();
  let stored = 0;
  // No blob expires before this time, so a sweep before it would find nothing.
  let nextExpiry = Infinity;

  const fresh = (id, now = Date.now()) => {
    const box = [];
    for (const item of boxes.get(id) ?? []) {
      if (now - item.at < ttlMs) box.push(item);
      else stored -= item.size;
    }
    if (box.length) boxes.set(id, box);
    else boxes.delete(id);
    return box;
  };

  // Boxes nobody polls must still give back their slots and bytes.
  const sweep = () => {
    const now = Date.now();
    if (now < nextExpiry) return;
    nextExpiry = Infinity;
    for (const id of [...boxes.keys()]) {
      for (const item of fresh(id, now)) nextExpiry = Math.min(nextExpiry, item.at + ttlMs);
    }
  };

  const take = id => {
    const box = fresh(id);
    boxes.delete(id);
    for (const item of box) stored -= item.size;
    return box.map(item => item.blob);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://relay.invalid');
      if (url.pathname === '/v1/health' && req.method === 'GET') return reply(res, 200, { ok: true });
      const match = BOX.exec(url.pathname);
      if (!match) return reply(res, 404, { error: 'not-found' });
      const id = match[1];

      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req, maxBlob + 64));
        if (typeof body?.blob !== 'string' || !body.blob.length || body.blob.length > maxBlob) return reply(res, 400, { error: 'bad-blob' });
        const size = Buffer.byteLength(body.blob);
        const full = () => (!boxes.has(id) && boxes.size >= maxBoxes) || stored + size > maxBytes;
        if (full()) sweep();
        if (full()) return reply(res, 503, { error: 'full' });
        const box = fresh(id);
        observe?.(id, body.blob);
        const at = Date.now();
        box.push({ blob: body.blob, at, size });
        stored += size;
        nextExpiry = Math.min(nextExpiry, at + ttlMs);
        while (box.length > maxPerBox) stored -= box.shift().size;
        boxes.set(id, box);
        for (const wake of waiters.get(id) ?? []) wake();
        return reply(res, 202, { queued: true });
      }

      if (req.method === 'GET') {
        const key = String(req.headers['x-raven-key'] ?? '');
        const at = Number(req.headers['x-raven-at']);
        const signature = String(req.headers['x-raven-sig'] ?? '');
        if (!KEY.test(key) || nodeIdOf(key) !== id || !Number.isFinite(at) || Math.abs(Date.now() - at) > 120_000
          || !verifyBytes(key, relayProof(id, at), signature)) {
          return reply(res, 401, { error: 'unauthorized' });
        }
        const ready = take(id);
        const wait = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), maxWaitS);
        if (ready.length || !wait) return reply(res, 200, { blobs: ready });
        let timer;
        const set = waiters.get(id) ?? new Set();
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          if (!set.size) waiters.delete(id);
          if (!res.writableEnded) reply(res, 200, { blobs: take(id) });
        };
        set.add(done);
        waiters.set(id, set);
        timer = setTimeout(done, wait * 1000);
        res.on('close', () => {
          clearTimeout(timer);
          set.delete(done);
          if (!set.size) waiters.delete(id);
        });
        return undefined;
      }
      return reply(res, 405, { error: 'method' });
    } catch (error) {
      if (res.headersSent) return undefined;
      return reply(res, error.status ?? 400, { error: error.status === 413 ? 'too-large' : 'bad-request' });
    }
  });
  server.headersTimeout = 10_000;
  let sweeper = null;
  server.on('listening', () => {
    clearInterval(sweeper);
    sweeper = setInterval(sweep, Math.min(Math.max(ttlMs, 1000), 60_000));
    sweeper.unref();
  });
  server.on('close', () => clearInterval(sweeper));
  return server;
}

/** The node's side: long-poll its own box, drop blobs into peers' boxes. */
export class RelayClient {
  constructor({ url, identity, selfId, onBlob, onError = () => {} }) {
    this.base = relayUrl(url);
    this.identity = identity;
    this.selfId = selfId;
    this.onBlob = onBlob;
    this.onError = onError;
    this.running = false;
    this.controller = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.#loop();
  }

  stop() {
    this.running = false;
    this.controller?.abort();
  }

  async post(peerId, blob) {
    const res = await fetch(`${this.base}/v1/box/${peerId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob }),
      signal: AbortSignal.timeout(10_000)
    });
    if (res.status !== 202) throw new Error(`relay refused the blob (${res.status})`);
  }

  async #loop() {
    let backoff = 500;
    while (this.running) {
      try {
        const at = Date.now();
        this.controller = new AbortController();
        const res = await fetch(`${this.base}/v1/box/${this.selfId}?wait=25`, {
          headers: {
            'x-raven-key': this.identity.sign.x,
            'x-raven-at': String(at),
            'x-raven-sig': signBytes(this.identity, relayProof(this.selfId, at))
          },
          signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(35_000)])
        });
        if (res.status !== 200) throw new Error(`relay answered ${res.status}`);
        const { blobs } = await res.json();
        backoff = 500;
        for (const blob of Array.isArray(blobs) ? blobs : []) {
          try {
            await this.onBlob(blob);
          } catch (error) {
            this.onError(error);
          }
        }
      } catch (error) {
        if (!this.running) break;
        this.onError(error);
        await new Promise(resolve => setTimeout(resolve, backoff).unref?.());
        backoff = Math.min(backoff * 2, 15_000);
      }
    }
  }
}
