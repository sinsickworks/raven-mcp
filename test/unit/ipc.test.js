// The local control connection: the node and its client each prove that they
// know the token in the node's home, and the token never crosses the
// connection. Its name can be predicted, so a fake may be listening there.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, test } from 'node:test';
import { randomId } from '../../src/identity.js';
import { connectControl, controlPath, serveControl } from '../../src/ipc.js';
import { scanForLeaks } from '../../src/privacy.js';
import { Store } from '../../src/store.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', 'test-results');
const dirs = [];
after(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A deadline that does not keep the test process alive after the test is done.
const deadline = ms => new Promise(resolve => setTimeout(resolve, ms).unref());
const proofWith = (token, ...parts) => createHmac('sha256', Buffer.from(token)).update(['raven control v1', ...parts].join('|')).digest('base64url');

function newHome() {
  mkdirSync(ROOT, { recursive: true });
  const dir = mkdtempSync(path.join(ROOT, 'ipc-'));
  dirs.push(dir);
  const store = new Store(path.join(dir, 'node'));
  store.init({ label: 'seoul' });
  return store;
}

/** The node's side, recording what was opened and called. */
async function serve(store, options) {
  const seen = { opened: [], called: [] };
  const server = await serveControl(store.home, store.token(), {
    open: role => { seen.opened.push(role); return { role, hello: { role } }; },
    call: async (context, method) => { seen.called.push(method); return { role: context.role, method }; },
    close: () => {}
  }, options);
  return { server, seen };
}

test('clients find the same running node when the MCP launcher omits TMPDIR', async () => {
  const store = newHome();
  const original = process.env.TMPDIR;
  let active;
  let client;
  try {
    process.env.TMPDIR = store.home;
    active = await serve(store);
    delete process.env.TMPDIR;
    client = await connectControl(store.home, 'agent');
    assert.equal(client.info.role, 'agent');
    assert.deepEqual(await client.call('ping'), { role: 'agent', method: 'ping' });
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    client?.close();
    await active?.server.close();
  }
});

test('an ordinary file at the Unix socket path is left alone', { skip: process.platform === 'win32' }, async () => {
  const store = newHome();
  const where = controlPath(store.home);
  writeFileSync(where, 'existing file', { flag: 'wx', mode: 0o600 });
  try {
    await assert.rejects(serve(store), /path is occupied/);
    assert.equal(readFileSync(where, 'utf8'), 'existing file');
  } finally {
    rmSync(where, { force: true });
  }
});

/** A client that writes the wire format by hand. next() is null once the connection is closed. */
function raw(store) {
  const socket = net.connect(controlPath(store.home));
  const received = [];
  const waiting = [];
  let buffer = '';
  let ended = false;
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      received.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
    while (waiting.length && received.length) waiting.shift()(received.shift());
  });
  const closed = new Promise(resolve => socket.on('close', () => {
    ended = true;
    while (waiting.length) waiting.shift()(null);
    resolve();
  }));
  socket.on('error', () => {});
  return {
    send: value => socket.write(`${JSON.stringify(value)}\n`),
    next: (ms = 5000) => Promise.race([
      new Promise(resolve => {
        if (received.length) resolve(received.shift());
        else if (ended) resolve(null);
        else waiting.push(resolve);
      }),
      deadline(ms).then(() => { throw new Error('no answer from the node'); })
    ]),
    closed: (ms = 5000) => Promise.race([closed.then(() => true), deadline(ms).then(() => false)]),
    destroy: () => socket.destroy()
  };
}

test('a fake listener that does not know the token is refused and never sees the token', { timeout: 20_000 }, async () => {
  const store = newHome();
  const token = store.token();
  const received = [];
  const sockets = new Set();
  let answer;
  const fake = net.createServer(socket => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      received.push(chunk);
      socket.write(answer());
    });
    socket.on('error', () => {});
  });
  await new Promise(resolve => fake.listen(controlPath(store.home), resolve));
  try {
    const answers = {
      'a made-up proof': () => `${JSON.stringify({ nonce: randomId(32), proof: randomId(32) })}\n`,
      'a node of 0.1.0': () => `${JSON.stringify({ ok: false, error: 'unauthorized' })}\n`,
      'not JSON': () => 'hello\n'
    };
    for (const [name, make] of Object.entries(answers)) {
      answer = make;
      for (const role of ['admin', 'agent']) {
        await assert.rejects(connectControl(store.home, role), error => {
          assert.equal(error.code, 'unverified-node', `${name}, ${role}`);
          assert.match(error.message, /could not prove that it is this Raven node/);
          assert.match(error.message, /different home/);
          assert.deepEqual(scanForLeaks(error.message, [token, store.home]), []);
          return true;
        });
      }
    }
    await sleep(100);
    const lines = received.join('').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 6, 'one line per connection');
    for (const line of lines) assert.deepEqual(Object.keys(line), ['nonce']);
    assert.equal(new Set(lines.map(line => line.nonce)).size, 6, 'a fresh nonce for every connection');
    assert.ok(!received.join('').includes(token), 'the token reached the fake listener');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => fake.close(resolve));
  }
});

test('a client with the wrong token is refused and cannot call anything', { timeout: 20_000 }, async () => {
  const store = newHome();
  const { server, seen } = await serve(store);
  try {
    const mine = randomId(32);
    const wrong = raw(store);
    wrong.send({ nonce: mine });
    const challenge = await wrong.next();
    assert.match(challenge.nonce, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(challenge.proof, proofWith(store.token(), 'server', mine, challenge.nonce), 'the node proves itself first');
    wrong.send({ role: 'admin', proof: proofWith(randomId(32), 'client', 'admin', mine, challenge.nonce) });
    wrong.send({ id: 1, method: 'peers', params: {} });
    assert.deepEqual(await wrong.next(), { ok: false, error: 'unauthorized' });
    assert.equal(await wrong.next(), null, 'no answer to the call');
    assert.ok(await wrong.closed());

    // A call in place of the nonce, or in place of the proof, and a proof made for another role.
    const early = raw(store);
    early.send({ id: 1, method: 'peers', params: {} });
    assert.deepEqual(await early.next(), { ok: false, error: 'unauthorized' });
    const skipped = raw(store);
    skipped.send({ nonce: randomId(32) });
    await skipped.next();
    skipped.send({ id: 1, method: 'peers', params: {} });
    assert.deepEqual(await skipped.next(), { ok: false, error: 'unauthorized' });
    const other = raw(store);
    const nonce = randomId(32);
    other.send({ nonce });
    const theirs = (await other.next()).nonce;
    other.send({ role: 'admin', proof: proofWith(store.token(), 'client', 'agent', nonce, theirs) });
    assert.deepEqual(await other.next(), { ok: false, error: 'unauthorized' });
    // The token itself, as 0.1.0 clients sent it.
    const old = raw(store);
    old.send({ role: 'admin', token: store.token() });
    assert.deepEqual(await old.next(), { ok: false, error: 'unauthorized' });
    for (const client of [early, skipped, other, old]) assert.ok(await client.closed());

    assert.deepEqual(seen, { opened: [], called: [] });
  } finally {
    await server.close();
  }
});

test('a connection that does not finish the handshake in time is dropped', { timeout: 20_000 }, async () => {
  const store = newHome();
  const { server, seen } = await serve(store, { handshakeMs: 200 });
  try {
    const started = Date.now();
    const silent = raw(store);
    const halfway = raw(store);
    halfway.send({ nonce: randomId(32) });
    assert.ok((await halfway.next()).proof);
    assert.deepEqual(await Promise.all([silent.closed(), halfway.closed()]), [true, true]);
    assert.ok(Date.now() - started >= 150, 'not before the timeout');

    const admin = await connectControl(store.home, 'admin');
    await sleep(400);
    assert.deepEqual(await admin.call('ping'), { role: 'admin', method: 'ping' }, 'a finished handshake keeps its connection');
    admin.close();
    assert.deepEqual(seen.opened, ['admin']);
  } finally {
    await server.close();
  }
});

test('a recorded client proof does not open another connection', { timeout: 20_000 }, async () => {
  const store = newHome();
  const { server, seen } = await serve(store);
  try {
    const mine = randomId(32);
    const first = raw(store);
    first.send({ nonce: mine });
    const one = await first.next();
    const recorded = { role: 'admin', proof: proofWith(store.token(), 'client', 'admin', mine, one.nonce) };
    first.send(recorded);
    assert.deepEqual(await first.next(), { ok: true, role: 'admin' });

    const replay = raw(store);
    replay.send({ nonce: mine });
    const two = await replay.next();
    assert.notEqual(two.nonce, one.nonce, 'the node picks a fresh nonce for every connection');
    replay.send(recorded);
    assert.deepEqual(await replay.next(), { ok: false, error: 'unauthorized' });
    assert.deepEqual(seen.opened, ['admin']);
    first.destroy();
  } finally {
    await server.close();
  }
});

test('a listener that never answers, or answers with something unusable, gives an error: no hang and no crash', { timeout: 20_000 }, async () => {
  const store = newHome();
  const token = store.token();
  const sockets = new Set();
  let answer = null;
  const fake = net.createServer(socket => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('data', () => answer && socket.write(answer));
    socket.on('error', () => {});
  });
  await new Promise(resolve => fake.listen(controlPath(store.home), resolve));
  try {
    const started = Date.now();
    await assert.rejects(connectControl(store.home, 'admin', { handshakeMs: 200 }), error => {
      assert.equal(error.code, 'not-answering');
      assert.match(error.message, /within 0\.2 seconds/);
      assert.match(error.message, /too busy to answer, or another program may be listening there/);
      assert.match(error.message, /Nothing secret was sent/);
      assert.deepEqual(scanForLeaks(error.message, [token, store.home]), []);
      return true;
    });
    const waited = Date.now() - started;
    assert.ok(waited >= 150 && waited < 3000, `gave up after ${waited} ms`);

    // JSON that is no proof, including a proof that cannot even be turned into text.
    for (const line of ['null', '[]', '5', '"x"', JSON.stringify({ nonce: randomId(32), proof: { toString: 1 } })]) {
      answer = `${line}\n`;
      await assert.rejects(connectControl(store.home, 'agent', { handshakeMs: 2000 }), error => error.code === 'unverified-node', line);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => fake.close(resolve));
  }
});

test('the client handshake timer keeps no process alive', { timeout: 20_000 }, async () => {
  const store = newHome();
  const module = name => JSON.stringify(new URL(`../../src/${name}.js`, import.meta.url).href);
  const script = `
    import { connectControl, serveControl } from ${module('ipc')};
    import { Store } from ${module('store')};
    const store = new Store(process.argv[1]);
    const server = await serveControl(store.home, store.token(), { open: role => ({ hello: { role } }), call: async () => 'pong', close: () => {} });
    const control = await connectControl(store.home, 'admin');
    console.log(await control.call('ping'));
    control.close();
    await server.close();
  `;
  const started = Date.now();
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, store.home], { windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { out += chunk; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('the client process did not exit by itself')); }, 15_000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
  });
  assert.deepEqual([result.code, result.out.trim()], [0, 'pong']);
  assert.ok(Date.now() - started < 4000, 'it did not wait for the 5 s handshake timer');
});

test('nothing a client sends ends the node: a call that is not an object drops only that connection', { timeout: 20_000 }, async () => {
  const store = newHome();
  const { server, seen } = await serve(store);
  const unhandled = [];
  const record = error => unhandled.push(error);
  process.on('unhandledRejection', record);
  const handshake = async client => {
    const mine = randomId(32);
    client.send({ nonce: mine });
    const theirs = (await client.next()).nonce;
    client.send({ role: 'agent', proof: proofWith(store.token(), 'client', 'agent', mine, theirs) });
    assert.deepEqual(await client.next(), { ok: true, role: 'agent' });
  };
  try {
    for (const value of [null, [], 5, 'x']) {
      const client = raw(store);
      await handshake(client);
      client.send(value);
      assert.equal(await client.next(), null, `${JSON.stringify(value)} gets no answer`);
      assert.ok(await client.closed(), `${JSON.stringify(value)} ends that connection`);
    }
    // Before the handshake: a proof that cannot even be turned into text.
    const odd = raw(store);
    odd.send({ nonce: randomId(32) });
    await odd.next();
    odd.send({ role: 'agent', proof: { toString: 1 } });
    assert.deepEqual(await odd.next(), { ok: false, error: 'unauthorized' });

    const admin = await connectControl(store.home, 'admin');
    assert.deepEqual(await admin.call('ping'), { role: 'admin', method: 'ping' }, 'the node still serves new connections');
    admin.close();
    assert.deepEqual(seen.called, ['ping']);
    assert.deepEqual(unhandled.map(String), []);
  } finally {
    process.off('unhandledRejection', record);
    await server.close();
  }
});

test('the node counts a client proof only when it is a string; a throw while it reads a line refuses only that connection', { timeout: 20_000 }, async () => {
  const store = newHome();
  const { server, seen } = await serve(store);
  const unhandled = [];
  const record = error => unhandled.push(error);
  process.on('unhandledRejection', record);
  try {
    // The right proof inside an array turns into the same text, so only its type gives it away.
    const wraps = [right => [right], () => ({ toString: 1 }), () => ({}), () => 5, () => true, () => null];
    for (const wrap of wraps) {
      const client = raw(store);
      const mine = randomId(32);
      client.send({ nonce: mine });
      const theirs = (await client.next()).nonce;
      const value = wrap(proofWith(store.token(), 'client', 'agent', mine, theirs));
      client.send({ role: 'agent', proof: value });
      assert.deepEqual(await client.next(), { ok: false, error: 'unauthorized' }, `proof ${typeof value}`);
      assert.ok(await client.closed());
    }
    assert.deepEqual(seen.opened, []);
    const admin = await connectControl(store.home, 'admin');
    assert.deepEqual(await admin.call('ping'), { role: 'admin', method: 'ping' }, 'the node still serves new connections');
    admin.close();
  } finally {
    await server.close();
  }

  // Any throw in the line handler, here from opening the session, ends only that connection.
  let opens = 0;
  const shaky = await serveControl(store.home, store.token(), {
    open: role => {
      if (++opens === 1) throw new Error('open failed');
      return { role, hello: { role } };
    },
    call: async () => 'pong',
    close: () => {}
  });
  try {
    await assert.rejects(connectControl(store.home, 'admin', { handshakeMs: 2000 }), error => error.code === 'closed');
    const admin = await connectControl(store.home, 'admin');
    assert.equal(await admin.call('ping'), 'pong', 'the node still serves new connections');
    admin.close();
    assert.deepEqual(unhandled.map(String), []);
  } finally {
    process.off('unhandledRejection', record);
    await shaky.close();
  }
});

test('a client counts the node proof only when it is a string; an answer it cannot read ends the call, not the process', { timeout: 20_000 }, async () => {
  const store = newHome();
  const token = store.token();
  const sockets = new Set();
  const heard = [];
  let respond = null;
  // A listener that knows the token, so it can say anything a node could and more.
  const fake = net.createServer(socket => {
    sockets.add(socket);
    const said = [];
    heard.push(said);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        said.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
        const reply = respond(said);
        if (reply !== undefined) socket.write(`${JSON.stringify(reply)}\n`);
      }
    });
    socket.on('error', () => {});
  });
  await new Promise(resolve => fake.listen(controlPath(store.home), resolve));
  const theirs = randomId(32);
  const rightFor = said => proofWith(token, 'server', said[0].nonce, theirs);
  try {
    const wraps = [right => [right], () => ({ toString: 1 }), () => ({}), () => 5, () => true, () => null];
    for (const wrap of wraps) {
      respond = said => (said.length === 1 ? { nonce: theirs, proof: wrap(rightFor(said)) } : undefined);
      await assert.rejects(connectControl(store.home, 'agent', { handshakeMs: 2000 }), error => error.code === 'unverified-node');
      const said = heard.at(-1);
      assert.equal(said.length, 1, 'the client sent nothing after its nonce');
      assert.deepEqual(Object.keys(said[0]), ['nonce']);
    }

    // After the handshake: an error whose message cannot be turned into text.
    respond = said => [
      { nonce: theirs, proof: rightFor(said) },
      { ok: true, role: 'admin' },
      { id: said.at(-1).id, error: { code: 'failed', message: { toString: 1 } } }
    ][said.length - 1];
    const control = await connectControl(store.home, 'admin', { handshakeMs: 2000 });
    const call = control.call('status');
    await assert.rejects(Promise.race([call, deadline(3000).then(() => { throw new Error('the call never ended'); })]), error => error.code === 'closed');
    assert.ok(control.closed);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => fake.close(resolve));
  }
});
