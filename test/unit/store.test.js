import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { connectControl, controlPath, serveControl } from '../../src/ipc.js';
import { replaceFile, Store } from '../../src/store.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', 'test-results');
const dirs = [];
const temp = () => {
  // test-results/ is not in git, so a fresh clone does not have it yet.
  mkdirSync(ROOT, { recursive: true });
  const dir = mkdtempSync(path.join(ROOT, 'unit-'));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));

test('a home holds keys, settings and logs, and is created once', () => {
  const store = new Store(path.join(temp(), 'node'));
  store.init({ label: 'seoul' });
  for (const name of ['identity.json', 'config.json', 'peers.json', 'state.json', 'control.token']) assert.ok(existsSync(store.file(name)), name);
  assert.throws(() => store.init({ label: 'seoul' }), /already exists/);
  const loaded = store.load();
  assert.equal(loaded.identity.label, 'seoul');
  assert.deepEqual(loaded.config, { relay: null, stun: [] });
  assert.match(store.token(), /^[A-Za-z0-9_-]{43}$/);
  if (process.platform !== 'win32') assert.equal(statSync(store.file('identity.json')).mode & 0o077, 0);
  store.appendEvidence({ n: 1, kind: 'test' });
  store.appendEvidence({ n: 2, kind: 'test' });
  readFileSync(store.file('evidence.jsonl'));
  assert.equal(new Store(store.home).load().evidence.length, 2);
});

test('after a torn or unterminated log entry a new append stays readable', () => {
  const store = new Store(temp());
  store.init({ label: 'seoul' });
  writeFileSync(store.file('changes.jsonl'), '{"id":"seoul#1"}\n{"id":');
  writeFileSync(store.file('evidence.jsonl'), '{"n":1}');
  const reopened = new Store(store.home);
  reopened.load();
  reopened.appendChange({ id: 'seoul#2' });
  reopened.appendEvidence({ n: 2 });
  reopened.appendEvidence({ n: 3 });
  const after = new Store(store.home).load();
  assert.deepEqual(after.changes.map(c => c.id), ['seoul#1', 'seoul#2']);
  assert.deepEqual(after.evidence.map(e => e.n), [1, 2, 3]);
});

test('the local control connection needs the token from the home', async () => {
  const home = path.join(temp(), 'node');
  const store = new Store(home);
  store.init({ label: 'seoul' });
  const opened = [];
  const server = await serveControl(home, store.token(), {
    open: role => { opened.push(role); return { role, hello: { role } }; },
    call: async (context, method, params) => ({ role: context.role, method, echo: params.x }),
    close: () => {}
  });
  try {
    const admin = await connectControl(home, 'admin');
    assert.deepEqual(await admin.call('ping', { x: 1 }), { role: 'admin', method: 'ping', echo: 1 });
    admin.close();
    const agent = await connectControl(home, 'agent');
    assert.equal(agent.info.role, 'agent');
    assert.deepEqual(await agent.call('ping', { x: 2 }), { role: 'agent', method: 'ping', echo: 2 });
    agent.close();
    const wrong = new Store(path.join(temp(), 'other'));
    wrong.init({ label: 'other' });
    // Same pipe, a token sent in the clear: refused, whichever token it is.
    for (const token of [wrong.token(), store.token()]) {
      const forged = await import('node:net').then(net => new Promise(resolve => {
        const socket = net.connect(controlPath(home));
        socket.setEncoding('utf8');
        socket.on('data', data => { resolve(data); socket.destroy(); });
        socket.write(`${JSON.stringify({ role: 'admin', token })}\n`);
      }));
      assert.match(forged, /unauthorized/);
    }
    assert.deepEqual(opened, ['admin', 'agent']);
    await assert.rejects(serveControl(home, store.token(), { open() {}, call() {}, close() {} }), /already running/);
  } finally {
    await server.close();
  }
  await assert.rejects(connectControl(home, 'agent'), /not running/);
});

/** An old file and the temp file meant to replace it. */
function replacement() {
  const dir = temp();
  const file = path.join(dir, 'state.json');
  const temporary = `${file}.1.tmp`;
  writeFileSync(file, 'old\n');
  writeFileSync(temporary, 'new\n');
  return { dir, file, temporary };
}

/** A rename that fails with codes[n] on try n, then renames for real. */
function flakyRename(codes) {
  const tries = [];
  const rename = (from, to) => {
    tries.push(from);
    const code = codes[tries.length - 1];
    if (code) throw Object.assign(new Error(`synthetic ${code} on try ${tries.length}`), { code });
    renameSync(from, to);
  };
  return { rename, tries };
}

function recordedWaits() {
  const waits = [];
  return { wait: ms => waits.push(ms), waits };
}

const leftovers = dir => readdirSync(dir).filter(name => name.endsWith('.tmp'));
const sum = list => list.reduce((total, ms) => total + ms, 0);

test('on Windows, a replacement that fails with EPERM, EACCES or EBUSY is tried again until it works', () => {
  for (const codes of [['EPERM', 'EPERM', 'EPERM'], ['EACCES'], ['EBUSY', 'EPERM']]) {
    const { dir, file, temporary } = replacement();
    const { rename, tries } = flakyRename(codes);
    const { wait, waits } = recordedWaits();
    replaceFile(temporary, file, { rename, wait, platform: 'win32' });
    assert.equal(readFileSync(file, 'utf8'), 'new\n', codes.join());
    assert.equal(tries.length, codes.length + 1);
    assert.equal(waits.length, codes.length);
    assert.ok(waits.every(ms => ms > 0 && ms <= 200), `waits ${waits}`);
    assert.deepEqual(leftovers(dir), []);
  }
  // The real wait, which has to block because the store's callers are synchronous.
  const { dir, file, temporary } = replacement();
  const { rename } = flakyRename(['EPERM', 'EPERM']);
  const started = performance.now();
  replaceFile(temporary, file, { rename, platform: 'win32' });
  assert.ok(performance.now() - started >= 10, 'it waited between the tries');
  assert.equal(readFileSync(file, 'utf8'), 'new\n');
  assert.deepEqual(leftovers(dir), []);
});

test('a replacement that keeps failing gives up within a bounded number of tries and about a second, with the original error', () => {
  const always = Array(1000).fill('EPERM');
  const { dir, file, temporary } = replacement();
  const { rename, tries } = flakyRename(always);
  const { wait, waits } = recordedWaits();
  assert.throws(() => replaceFile(temporary, file, { rename, wait, platform: 'win32' }), error => {
    assert.equal(error.code, 'EPERM');
    assert.match(error.message, /^synthetic EPERM on try \d+$/);
    return true;
  });
  assert.ok(tries.length > 1 && tries.length <= 20, `${tries.length} tries`);
  assert.equal(waits.length, tries.length - 1, 'no wait after the last try');
  assert.ok(sum(waits) >= 500 && sum(waits) <= 1500, `${sum(waits)} ms of waiting in all`);
  assert.equal(readFileSync(file, 'utf8'), 'old\n', 'the old file is untouched');
  assert.deepEqual(leftovers(dir), [], 'the temp file is removed');

  // The same with the real wait.
  const again = replacement();
  const started = performance.now();
  assert.throws(() => replaceFile(again.temporary, again.file, { rename: flakyRename(always).rename, platform: 'win32' }), { code: 'EPERM' });
  const waited = performance.now() - started;
  assert.ok(waited >= 500 && waited < 3000, `gave up after ${Math.round(waited)} ms`);
  assert.deepEqual(leftovers(again.dir), []);
});

test('on other platforms, and for any other error, a failed replacement is tried once, without a wait', () => {
  for (const [platform, code] of [['linux', 'EPERM'], ['darwin', 'EBUSY'], ['linux', 'EACCES'], ['win32', 'ENOENT'], ['win32', 'EXDEV']]) {
    const { dir, file, temporary } = replacement();
    const { rename, tries } = flakyRename(Array(1000).fill(code));
    const { wait, waits } = recordedWaits();
    assert.throws(() => replaceFile(temporary, file, { rename, wait, platform }), { code }, `${platform} ${code}`);
    assert.equal(tries.length, 1, `${platform} ${code}`);
    assert.deepEqual(waits, []);
    assert.equal(readFileSync(file, 'utf8'), 'old\n');
    assert.deepEqual(leftovers(dir), []);
  }
});

test('a replacement that works at once does not wait', () => {
  for (const platform of ['win32', 'linux']) {
    const { dir, file, temporary } = replacement();
    const { rename, tries } = flakyRename([]);
    const { wait, waits } = recordedWaits();
    replaceFile(temporary, file, { rename, wait, platform });
    assert.equal(tries.length, 1);
    assert.deepEqual(waits, []);
    assert.equal(readFileSync(file, 'utf8'), 'new\n');
    assert.deepEqual(leftovers(dir), []);
  }
  // And the store's own saves leave no temp file behind.
  const store = new Store(path.join(temp(), 'node'));
  store.init({ label: 'seoul' });
  store.saveState({ seq: 1, sessionGen: 1, linkGen: {} });
  assert.deepEqual(store.load().state, { seq: 1, sessionGen: 1, linkGen: {} });
  assert.deepEqual(leftovers(store.home), []);
});
