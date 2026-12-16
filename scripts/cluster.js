// Runs real Raven nodes as separate processes on this machine, each with its
// own home, and drives them the way people and agents do: the raven CLI for
// people, the official MCP SDK client over stdio for agents. Used by the demo
// and the end-to-end tests. Nothing here talks to anything outside this machine.

import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { connectControl } from '../src/ipc.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = path.join(ROOT, 'bin', 'raven.js');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function baseEnv(extra = {}) {
  const env = { ...getDefaultEnvironment(), ...extra };
  delete env.RAVEN_HOME;
  return env;
}

/** Run one raven CLI command to completion. */
export function cli(args, { input, env = {}, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT, env: baseEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`raven ${args[0]} timed out`));
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

export async function waitFor(check, { timeoutMs = 20_000, intervalMs = 100, what = 'condition' } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    last = await check();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export class NodeProcess {
  constructor(cluster, label, home) {
    this.cluster = cluster;
    this.label = label;
    this.home = home;
    this.child = null;
    this.output = [];
  }

  cli(args, options) {
    return this.cluster.cli([...args, '--home', this.home], options);
  }

  async start({ faults = '' } = {}) {
    if (this.child) throw new Error(`${this.label} is already running`);
    const env = baseEnv(faults ? { RAVEN_FAULTS: faults } : {});
    const child = spawn(process.execPath, [BIN, 'up', '--home', this.home], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.exited = new Promise(resolve => child.on('exit', code => {
      if (this.child === child) this.child = null;
      resolve(code);
    }));
    child.stdout.setEncoding('utf8').on('data', chunk => this.output.push(...chunk.split('\n').filter(Boolean)));
    child.stderr.setEncoding('utf8').on('data', chunk => this.output.push(...chunk.split('\n').filter(Boolean)));
    await waitFor(async () => {
      if (!this.child) throw new Error(`${this.label} exited while starting: ${this.output.slice(-3).join(' | ')}`);
      try {
        const control = await connectControl(this.home, 'admin');
        control.close();
        return true;
      } catch {
        return false;
      }
    }, { what: `${this.label} to start` });
    return this;
  }

  async admin(method, params = {}) {
    const control = await connectControl(this.home, 'admin');
    try {
      return await control.call(method, params);
    } finally {
      control.close();
    }
  }

  async stop() {
    if (!this.child) return;
    const exited = this.exited;
    try {
      await this.admin('stop');
    } catch {
      this.child?.kill();
    }
    let timer;
    const code = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 15_000); })]);
    clearTimeout(timer);
    if (code === 'timeout') {
      this.child?.kill();
      await exited;
    }
  }

  async restart(options) {
    await this.stop();
    return this.start(options);
  }

  async peer(name) {
    return (await this.admin('peers')).find(peer => peer.name === name) ?? null;
  }

  /** Wait until the link to a peer is open with a generation above `after`. */
  async linkTo(name, { after = 0, timeoutMs = 30_000 } = {}) {
    return waitFor(async () => {
      const peer = await this.peer(name);
      return peer?.link.state === 'open' && peer.link.gen > after ? peer.link : null;
    }, { timeoutMs, what: `${this.label}'s link to ${name}` });
  }

  /** Start an agent session: a real MCP client running `raven mcp` over stdio. */
  async agent({ name = 'agent', modern = false } = {}) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN, 'mcp', '--home', this.home],
      cwd: ROOT,
      env: baseEnv(),
      stderr: 'pipe'
    });
    const client = new Client({ name: `${this.label}-${name}`, version: '0.0.0' }, modern ? { versionNegotiation: { mode: 'auto' } } : {});
    await client.connect(transport);
    const agent = new Agent(this, client);
    this.cluster.agents.add(agent);
    return agent;
  }
}

export class Agent {
  constructor(node, client) {
    this.node = node;
    this.client = client;
  }

  /** Call a tool; returns { ok, text, data } and never throws for tool errors. */
  async call(name, args = {}) {
    const result = await this.client.callTool({ name, arguments: args });
    return {
      ok: !result.isError,
      text: result.content?.map(item => item.text ?? '').join('\n') ?? '',
      data: result.structuredContent ?? null,
      raw: result
    };
  }

  /** Like call, but a tool error is an exception. */
  async must(name, args = {}) {
    const result = await this.call(name, args);
    if (!result.ok) throw new Error(`${name} failed: ${result.text}`);
    return result;
  }

  async close() {
    this.node.cluster.agents.delete(this);
    await this.client.close().catch(() => {});
  }
}

export class Cluster {
  constructor(dir) {
    this.dir = path.resolve(dir);
    this.nodes = [];
    this.agents = new Set();
    mkdirSync(this.dir, { recursive: true });
  }

  cli(args, options) {
    return cli(args, options);
  }

  async node(label, { relay = null, faults = '', start = true } = {}) {
    const home = path.join(this.dir, label);
    const init = await cli(['init', '--label', label, '--home', home, ...(relay ? ['--relay', relay] : [])]);
    if (init.code !== 0) throw new Error(`raven init failed: ${init.stderr}`);
    const node = new NodeProcess(this, label, home);
    this.nodes.push(node);
    if (start) await node.start({ faults });
    return node;
  }

  /** Pair two running nodes with the CLI, as two people would: invite, accept, accept the reply. */
  async pair(a, b) {
    const invite = await a.cli(['invite', '--json']);
    if (invite.code !== 0) throw new Error(`invite failed: ${invite.stderr}`);
    const reply = await b.cli(['accept', '--json'], { input: JSON.parse(invite.stdout).code });
    if (reply.code !== 0) throw new Error(`accept invite failed: ${reply.stderr}`);
    const replyResult = JSON.parse(reply.stdout);
    const done = await a.cli(['accept', '--json'], { input: replyResult.code });
    if (done.code !== 0) throw new Error(`accept reply failed: ${done.stderr}`);
    const paired = JSON.parse(done.stdout);
    await b.linkTo(a.label);
    return { link: paired.link, safety: { [a.label]: paired.safety, [b.label]: replyResult.safety }, codeLengths: [JSON.parse(invite.stdout).code.length, replyResult.code.length] };
  }

  /** Reconnect two paired nodes by hand: an offer code one way, an answer code back. */
  async reconnect(a, b) {
    const before = (await a.peer(b.label))?.link.gen ?? 0;
    const offer = await a.cli(['connect', b.label, '--json']);
    if (offer.code !== 0) throw new Error(`connect failed: ${offer.stderr}`);
    const answer = await b.cli(['accept', '--json'], { input: JSON.parse(offer.stdout).code });
    if (answer.code !== 0) throw new Error(`accept offer failed: ${answer.stderr}`);
    const done = await a.cli(['accept', '--json'], { input: JSON.parse(answer.stdout).code });
    if (done.code !== 0) throw new Error(`accept answer failed: ${done.stderr}`);
    return a.linkTo(b.label, { after: before });
  }

  async close({ keep = false } = {}) {
    await Promise.all([...this.agents].map(agent => agent.close()));
    await Promise.all(this.nodes.map(node => node.stop().catch(() => {})));
    if (!keep) rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
