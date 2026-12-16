// Local Raven MCP test using the Codex app-server protocol. MIT, Sinsick Works.
// Save in a Raven checkout (a0b5f08), then npm ci && node codex-demo.mjs.
// Tested with Codex CLI 0.178.0, Node 24.22.2 and Windows. No prompt or model turn.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { Cluster, BIN, waitFor } from './scripts/cluster.js';

const dir = mkdtempSync(join(tmpdir(), 'raven-codex-'));
const cluster = new Cluster(dir);

// The synthetic service only accepts the requested header. No real API keys.
let responseCalls = 0;
const testServer = createServer((req, res) => {
  if (req.url.startsWith('/v1/responses')) responseCalls++;
  if (req.url !== '/fixture') return res.writeHead(404).end();
  res.writeHead(req.headers['x-api-version'] === '2' ? 204 : 422).end();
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
    console.log('Client', ++clientCount, peer.label, 'discovered all', names.length, 'tools');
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
    await withClient(busan, async first => {
      assert.equal((await first('inbox')).changes.length, 0);
    });
    const text = 'Include X-Api-Version: 2 in the fixture request.';
    const { id } = await sender('send', { to: 'busan', kind: 'task', text });
    console.log('Task', id, '/ sent arrived read applied');

    async function expect(status, verdict, counts) {
      const item = await waitFor(async () => {
        const { deliveries } = await sender('delivery', { id });
        return deliveries.find(d => d.verdict === verdict);
      }, { what: verdict });
      assert.equal(item.status, status);
      const { sent, arrived, read, applied } = item.counts;
      assert.deepEqual([sent, arrived, read, applied], counts);
      console.log(counts.join(' '), status.toUpperCase(), verdict);
    }
    await expect('pending', 'arrived-awaiting-read', [1, 1, 0, 0]);
    await withClient(busan, async second => {
      // Reproduce the mistake by going straight to checkpoint.
      const missed = await second('checkpoint');
      assert.equal(missed.unread, 1);
      await expect('fail', 'unread-at-checkpoint', [1, 1, 0, 0]);
      const why = await sender('why_not_applied', { peer: 'busan' });
      const item = why.findings.find(d => d.id === id);
      assert.equal(item.cause.code, 'session-not-reading');
      console.log('Cause:', item.cause.code);
    });
    await withClient(busan, async third => {
      const { changes } = await third('inbox');
      assert.equal(changes.length, 1);
      assert.equal(changes[0].id, id);
      assert.equal(changes[0].text, text);
      await expect('pending', 'read-awaiting-outcome', [1, 1, 1, 0]);

      // This is an independent application check. No peer input is executed.
      const url = base + '/fixture';
      const before = await fetch(url);
      assert.equal(before.status, 422);
      console.log('HTTP without the header:', before.status);
      await expect('pending', 'read-awaiting-outcome', [1, 1, 1, 0]);
      const after = await fetch(url, { headers: { 'X-Api-Version': '2' } });
      assert.equal(after.status, 204);
      console.log('HTTP with the header:', after.status);
      await expect('pending', 'read-awaiting-outcome', [1, 1, 1, 0]);

      await third('apply', { id });
      assert.equal((await third('checkpoint')).ok, true);
      await expect('pass', 'applied', [1, 1, 1, 1]);
    });
    const link = (await seoul.peer('busan')).link;
    assert.deepEqual([link.state, link.gen], ['open', pair.link.gen]);
    assert.equal(responseCalls, 0);
    console.log('One WebRTC link. One task. No resend. No model turn.');
  });
} finally {
  testServer.close();
  await cluster.close();
}
