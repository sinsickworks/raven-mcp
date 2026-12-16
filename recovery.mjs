// MIT, Sinsick Works. A delivery receipt and a database effect are separate observations.
// Place beside package.json in sinsickworks/raven-mcp at a0b5f08. Run npm ci, then
// node recovery.mjs (Node 24.22.2, Codex CLI 0.178.0). All data is synthetic.
// A test worker exits at a specified boundary. Codex sessions close normally.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { Cluster, BIN, waitFor } from './scripts/cluster.js';

import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// This worker handles a fixed synthetic operation on one private test database.
// No message text is interpreted or executed. The receipt and effect can share
// a transaction here because this counter lives in the same SQLite database.
const op = 'sample-source/add-one/1';
function execute(file, point, payload = 'add-one') {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA synchronous = FULL');
    db.exec('BEGIN IMMEDIATE');
    const prior = db.prepare('SELECT payload, result FROM receipt WHERE op = ?').get(op);
    if (prior) {
      db.exec('ROLLBACK');
      if (prior.payload !== payload) return { state: 'conflict' };
      return { state: 'replayed', result: prior.result };
    }
    assert.equal(payload, 'add-one');
    const { value } = db.prepare('UPDATE counter SET value = value + 1 WHERE id = 1 RETURNING value').get();
    if (point === 'split') {
      db.exec('COMMIT'); // broken control: effect committed, receipt still missing
      process.exit(23);
    }
    db.prepare('INSERT INTO receipt(op, payload, result) VALUES (?, ?, ?)').run(op, payload, value);
    if (point === 'before') process.exit(23); // both writes uncommitted
    db.exec('COMMIT');
    if (point === 'after') process.exit(23); // both writes committed, no MCP apply yet
    return { state: 'written', result: value };
  } finally { db.close(); }
}

if (process.argv[2] === '--test-worker') {
  const [, , , path, point] = process.argv;
  assert(['split', 'before', 'after'].includes(point));
  assert(existsSync(path) && path.endsWith('.fixture.sqlite'));
  execute(path, point);
  throw Error('Expected an early exit');
}

function inspect(file) {
  const db = new DatabaseSync(file);
  try {
    const value = db.prepare('SELECT value FROM counter WHERE id = 1').get().value;
    const receipt = db.prepare('SELECT result FROM receipt WHERE op = ?').get(op);
    return [value, receipt?.result ?? null];
  } finally { db.close(); }
}

const dir = mkdtempSync(join(tmpdir(), 'raven-recovery-'));
const cluster = new Cluster(dir);
let responseCalls = 0;
const testServer = createServer((req, res) => {
  if (req.url.startsWith('/v1/responses')) responseCalls++;
  res.writeHead(404).end();
});
const names = ['apply', 'checkpoint', 'delivery', 'inbox', 'send', 'skip', 'status', 'wait', 'why_not_applied'];
let clientCount = 0;
let base;

function executable() {
  if (process.env.RAVEN_CODEX_BIN) return process.env.RAVEN_CODEX_BIN;
  if (process.platform !== 'win32') return 'codex';
  // Prefer the native binary so the process that owns the stdio pipes exits with its client.
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const pkg = join(dirname(process.execPath), 'node_modules', '@openai', 'codex');
  const bin = join(pkg, 'node_modules', '@openai', 'codex-win32-' + process.arch,
    'vendor', arch + '-pc-windows-msvc', 'bin', 'codex.exe');
  return existsSync(bin) ? bin : 'codex.exe';
}

async function withClient(peer, run) {
  const home = mkdtempSync(join(dir, 'client-'));
  const work = join(home, 'workspace');
  mkdirSync(work);
  // Only this test's node is registered. Nothing goes into the user's Codex home.
  writeFileSync(join(home, 'config.toml'), [
    'check_for_update_on_startup = false',
    'model_provider = "fixture"',
    'model = "local-test-only"',
    '[model_providers.fixture]',
    'name = "Loopback test, no model"',
    'base_url = "' + base + '/v1"',
    'wire_api = "responses"',
    'supports_websockets = false',
    '[analytics]', 'enabled = false',
    '[feedback]', 'enabled = false',
    '[mcp_servers.raven]',
    'command = ' + JSON.stringify(process.execPath),
    'args = ' + JSON.stringify([BIN, 'mcp', '--home', peer.home]),
    'startup_timeout_sec = 25',
    ''
  ].join('\n'));
  const env = { CODEX_HOME: home, HOME: home, USERPROFILE: home };
  for (const k of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TMP', 'TEMP', 'TMPDIR', 'LANG']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  const cmd = executable();
  const child = spawn(cmd, ['app-server', '--listen', 'stdio://'],
    { cwd: work, env, windowsHide: true });
  const pending = new Map();
  let seq = 0;
  const output = createInterface({ input: child.stdout });
  child.stderr.on('data', line => {
    if (process.env.RAVEN_DEMO_DEBUG) console.error(String(line).slice(0, 320));
  });
  const stopped = new Promise(resolve => child.once('close', resolve));
  const fail = e => {
    for (const req of pending.values()) req.reject(e);
    pending.clear();
  };
  child.on('error', fail);
  child.once('close', () => fail(new Error('Codex exited early')));
  child.stdin.on('error', fail);
  function send(packet) {
    child.stdin.write(JSON.stringify(packet) + '\n');
  }
  output.on('line', line => {
    let p;
    try { p = JSON.parse(line); } catch { fail(new Error('Invalid app-server response')); return; }
    if (p.method) {
      if (p.id != null) send({ id: p.id, error: { code: -32601, message: 'Unsupported request' } });
      return;
    }
    const req = pending.get(p.id);
    if (!req) return;
    pending.delete(p.id);
    if (p.error) req.reject(new Error(req.method + ': ' + p.error.message));
    else req.resolve(p.result);
  });
  function rpc(method, params) {
    const id = ++seq;
    let timeout;
    return new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Timeout: ' + method)), 35000);
      pending.set(id, { resolve, reject, method });
      send({ id, method, params });
    }).finally(() => { clearTimeout(timeout); pending.delete(id); });
  }
  try {
    await rpc('initialize', {
      clientInfo: { name: 'raven_demo', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    });
    send({ method: 'initialized', params: {} });
    const { thread } = await rpc('thread/start', { ephemeral: true, cwd: work, sandbox: 'read-only' });
    const threadId = thread.id;
    const info = await rpc('mcpServerStatus/list', { threadId, serverName: 'raven' });
    const server = info.data.find(s => s.name === 'raven');
    assert.deepEqual(Object.keys(server?.tools ?? {}).sort(), names);
    clientCount++;
    await run(async (tool, args = {}) => {
      const result = await rpc('mcpServer/tool/call', { threadId, server: 'raven', tool, arguments: args });
      assert(!result.isError, tool + ' returned an error');
      return result.structuredContent;
    });
    await rpc('thread/unsubscribe', { threadId });
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null && child.pid) child.kill();
    }, 15000);
    const code = await stopped;
    clearTimeout(timer);
    if (code !== 0 && child.pid) console.warn('App-server exit code:', code);
  }
}

try {
  await new Promise((resolve, reject) => {
    testServer.once('error', reject);
    testServer.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + testServer.address().port;
  const seoul = await cluster.node('seoul');
  const busan = await cluster.node('busan');
  const pair = await cluster.pair(seoul, busan);
  assert.equal(pair.safety.seoul, pair.safety.busan);


  await withClient(seoul, async sender => {
    console.log('stop point / before retry [value, receipt] / retry / value / sent arrived reads applied');
    for (const [point, interrupted, retry, expected] of [
      ['before', [0, null], 'written', 1],
      ['split',  [1, null], 'written', 2],
      ['after',  [1, 1],    'replayed', 1]
    ]) {
      // A new, independent database per case. Use a stable application operation ID
      // within the case. Do not treat a Raven display label as a global identifier.
      const file = join(dir, point + '.fixture.sqlite');
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)');
      db.exec('INSERT INTO counter VALUES (1,0)');
      db.exec('CREATE TABLE receipt (op TEXT PRIMARY KEY, payload TEXT NOT NULL, result INTEGER NOT NULL)');
      db.close();
      const text = JSON.stringify({ operation: op, action: 'add-one' });
      const { id } = await sender('send', { to: 'busan', kind: 'task', text });
      const expect = (reads, applied, verdict) => waitFor(async () => {
        const { deliveries } = await sender('delivery', { id });
        return deliveries.find(d => d.id === id && d.verdict === verdict &&
          d.counts.read === reads && d.counts.applied === applied);
      }, { what: verdict });
      async function inbox(call) {
        const { changes } = await call('inbox');
        assert.equal(changes.length, 1);
        assert.equal(changes[0].id, id);
        assert.equal(changes[0].text, text);
      }
      await expect(0, 0, 'arrived-awaiting-read');
      await withClient(busan, async first => {
        await inbox(first);
        await expect(1, 0, 'read-awaiting-outcome');
        const worker = spawnSync(process.execPath, [fileURLToPath(import.meta.url),
          '--test-worker', file, point], { cwd: dir, windowsHide: true, timeout: 15000 });
        assert.equal(worker.status, 23, 'worker failed to stop at ' + point);
        // This client ends its session without emitting apply.
      });
      const returned = await expect(1, 0, 'arrived-awaiting-read');
      assert(returned.evidence.some(e => e.fact === 'returned'));
      assert.deepEqual(inspect(file), interrupted);
      await withClient(busan, async second => {
        await inbox(second);
        await expect(2, 0, 'read-awaiting-outcome');
        const r = execute(file, 'retry');
        assert.equal(r.state, retry);
        assert.equal(r.result, expected);
        await second('apply', { id });
        assert.equal((await second('checkpoint')).ok, true);
      });
      const final = await expect(2, 1, 'applied');
      const { sent, arrived, read, applied, duplicatesSkipped } = final.counts;
      assert.deepEqual([sent, arrived, read, applied, duplicatesSkipped], [1, 1, 2, 1, 0]);
      assert.equal(final.status, 'pass');
      assert.deepEqual(inspect(file), [expected, expected]);
      console.log(point, JSON.stringify(interrupted), retry, expected, '/', sent, arrived, read, applied, final.status.toUpperCase());
      if (point === 'after') {
        // Advance the current counter independently, then ask for the original result.
        const other = new DatabaseSync(file);
        other.exec('UPDATE counter SET value = value + 10 WHERE id = 1');
        other.close();
        assert.deepEqual(execute(file, 'retry'), { state: 'replayed', result: 1 });
        assert.deepEqual(execute(file, 'retry', 'different-action'), { state: 'conflict' });
        assert.deepEqual(inspect(file), [11, 1]);
        console.log('Later value 11 / replay returned 1 / changed payload rejected / value still 11');
      }
    }
    const link = (await seoul.peer('busan')).link;
    assert.deepEqual([link.state, link.gen], ['open', pair.link.gen]);
    assert.equal(responseCalls, 0);
    assert.equal(clientCount, 7);
    console.log('One PC. Seven Codex app-server clients. No model turn. Three independent databases.');
  });
} finally {
  testServer.close();
  await cluster.close();
}
