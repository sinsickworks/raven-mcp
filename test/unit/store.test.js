import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { connectControl, controlPath, serveControl } from '../../src/ipc.js';
import { Store } from '../../src/store.js';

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
