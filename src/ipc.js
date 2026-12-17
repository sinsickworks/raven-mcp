// Local control connection between the running node and the processes that
// use it on the same machine: the CLI (role "admin") and the MCP adapter that
// an agent session starts (role "agent", one session per connection).
// Newline-delimited JSON over a named pipe (Windows) or a Unix socket.
//
// The name of the pipe or socket can be predicted, so whatever answers there
// may not be the node. The token in the node's home therefore never crosses
// the connection: each side proves that it knows it, over fresh nonces from
// both, and the client goes first only in sending a nonce.
//
//   client -> node    { nonce: c }
//   node -> client    { nonce: n, proof: HMAC(token, server|c|n) }
//   client -> node    { role, proof: HMAC(token, client|role|c|n) }
//   node -> client    { ok: true, ...hello }, then { id, method, params } calls
//
// Both sides give up on a handshake that has not finished within five seconds.

import { createHash, createHmac } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { b64u, randomId, sameText } from './identity.js';
import { Store } from './store.js';

const MAX_LINE = 512 * 1024;
const HANDSHAKE_MS = 5000;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const ROLES = new Set(['admin', 'agent']);

const nonceOf = message => (typeof message?.nonce === 'string' && NONCE.test(message.nonce) ? message.nonce : null);
const proof = (token, ...parts) => b64u(createHmac('sha256', Buffer.from(token)).update(['raven control v1', ...parts].join('|')).digest());

export function controlPath(home) {
  const resolved = path.resolve(home);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  // The MCP SDK can omit TMPDIR even when the shell running the node sets it.
  // Keep the socket short and independent of the launcher's environment.
  return process.platform === 'win32' ? `\\\\.\\pipe\\raven-${hash}` : `/tmp/raven-${hash}.sock`;
}

function lines(socket, onLine) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > MAX_LINE && !buffer.includes('\n')) {
      socket.destroy();
      return;
    }
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
    }
  });
}

const write = (socket, value) => !socket.destroyed && socket.write(`${JSON.stringify(value)}\n`);

export class ControlError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const unverified = () => new ControlError('unverified-node', 'Whatever answers on this node\'s control connection could not prove that it is this Raven node. '
  + 'Another program may be listening there, or the node was started from a different home or by an older version of Raven. '
  + 'Nothing secret was sent to it. Stop that process, then start the node again with "raven up".');

const silent = ms => new ControlError('not-answering', `The handshake on this node's control connection did not finish within ${ms / 1000} seconds. `
  + 'The node may be too busy to answer, or another program may be listening there in its place. Nothing secret was sent to it. '
  + 'Try again; if it keeps happening, end the node\'s process and anything else that may be listening in its place, then start the node again with "raven up".');

/**
 * handlers.open(role) -> context, handlers.call(context, method, params) -> result,
 * handlers.close(context). A connection that has not proved it knows the token
 * within handshakeMs is dropped.
 */
export async function serveControl(home, token, handlers, { handshakeMs = HANDSHAKE_MS } = {}) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    let context = null;
    let nonces = null;
    let refused = false;
    sockets.add(socket);
    const timer = setTimeout(() => context || socket.destroy(), handshakeMs);
    timer.unref();
    const refuse = () => {
      refused = true;
      write(socket, { ok: false, error: 'unauthorized' });
      socket.end();
    };
    const onLine = async line => {
      if (refused) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (!context) {
        // Nothing is opened or called before the client has proved it knows the token.
        if (!nonces) {
          const theirs = nonceOf(message);
          if (!theirs) return refuse();
          nonces = [theirs, randomId(32)];
          write(socket, { nonce: nonces[1], proof: proof(token, 'server', ...nonces) });
          return;
        }
        const role = ROLES.has(message?.role) ? message.role : null;
        if (!role || typeof message.proof !== 'string' || !sameText(message.proof, proof(token, 'client', role, ...nonces))) return refuse();
        clearTimeout(timer);
        context = handlers.open(role);
        write(socket, { ok: true, ...context.hello });
        return;
      }
      // A call is an object; anything else is dropped, like a line that is not JSON.
      if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        socket.destroy();
        return;
      }
      const { id, method, params } = message;
      try {
        write(socket, { id, result: await handlers.call(context, String(method), params ?? {}) });
      } catch (error) {
        write(socket, { id, error: { code: error.code ?? 'failed', message: error.message } });
      }
    };
    // Nothing a client sends may end the node: an unexpected throw ends only this connection.
    lines(socket, line => onLine(line).catch(() => socket.destroy()));
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
      if (context) handlers.close(context);
    });
  });
  const where = controlPath(home);
  const prior = process.platform !== 'win32' && lstatSync(where, { throwIfNoEntry: false });
  if (prior) {
    // Only reclaim an abandoned socket owned by this user.
    if (!prior.isSocket() || prior.uid !== process.getuid()) throw new Error('The Raven control socket path is occupied.');
    const state = await new Promise(resolve => {
      const probe = net.connect(where);
      probe.once('connect', () => { probe.destroy(); resolve('active'); });
      probe.once('error', error => resolve(error.code));
    });
    if (state === 'active') throw new Error('A Raven node is already running for this home.');
    if (state === 'ECONNREFUSED') {
      const current = lstatSync(where, { throwIfNoEntry: false });
      if (current && current.dev === prior.dev && current.ino === prior.ino) unlinkSync(where);
    } else if (state !== 'ENOENT') throw new Error('Cannot check the Raven control socket.');
  }
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE'
      ? new Error('A Raven node is already running for this home.')
      : error));
    server.listen(where, resolve);
  });
  return {
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
}

/**
 * Opens a control connection as role ("admin" or "agent"). Rejects with a
 * ControlError when no node runs there, when whatever answers cannot prove it
 * is this node, or when the handshake has not finished within handshakeMs.
 */
export async function connectControl(home, role, { handshakeMs = HANDSHAKE_MS } = {}) {
  const store = new Store(home);
  if (!store.exists()) throw new ControlError('no-node', `No Raven node in ${store.home}. Run "raven init --label <name>" first.`);
  const token = store.token();
  const socket = net.connect(controlPath(home));
  const pending = new Map();
  const mine = randomId(32);
  let hello;
  let connected = false;
  let verified = false;
  let next = 1;
  let closed = false;
  const ready = new Promise((resolve, reject) => { hello = { resolve, reject }; });
  const stop = error => {
    const waiter = hello;
    hello = null;
    waiter?.reject(error);
    socket.destroy();
  };
  // A node too busy to answer and a listener that never answers look the same
  // from here; either way the caller gets an error instead of waiting forever.
  const timer = setTimeout(() => stop(silent(handshakeMs)), handshakeMs);
  timer.unref();
  socket.once('connect', () => {
    connected = true;
    write(socket, { nonce: mine });
  });
  socket.on('error', () => {
    if (!connected) stop(new ControlError('not-running', 'The Raven node is not running. Start it with "raven up".'));
  });
  const onLine = line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      stop(verified ? new ControlError('closed', 'The node closed the connection.') : unverified());
      return;
    }
    if (!verified) {
      // Only a process that holds this home's token can answer our nonce.
      const theirs = nonceOf(message);
      if (!theirs || typeof message.proof !== 'string' || !sameText(message.proof, proof(token, 'server', mine, theirs))) {
        stop(unverified());
        return;
      }
      verified = true;
      write(socket, { role, proof: proof(token, 'client', role, mine, theirs) });
      return;
    }
    if (hello) {
      const { resolve, reject } = hello;
      hello = null;
      if (message?.ok) resolve(message);
      else reject(new ControlError('unauthorized', 'The node refused the control token.'));
      return;
    }
    const waiter = pending.get(message?.id);
    if (!waiter) return;
    // Read the answer before letting go of the call: if reading throws, the
    // call is still pending and fails with the connection instead of hanging.
    if (message.error) waiter.reject(new ControlError(message.error.code, message.error.message));
    else waiter.resolve(message.result);
    pending.delete(message.id);
  };
  lines(socket, line => {
    try {
      onLine(line);
    } catch {
      // Whatever answered sent a line this client cannot use: end the connection, do not crash.
      stop(verified ? new ControlError('closed', 'The node closed the connection.') : unverified());
    }
  });
  socket.on('close', () => {
    closed = true;
    hello?.reject(new ControlError('closed', 'The node closed the connection.'));
    for (const waiter of pending.values()) waiter.reject(new ControlError('closed', 'The Raven node stopped.'));
    pending.clear();
  });
  let info;
  try {
    info = await ready;
  } finally {
    clearTimeout(timer);
  }
  return {
    info,
    get closed() { return closed; },
    call(method, params = {}) {
      if (closed) return Promise.reject(new ControlError('closed', 'The Raven node is not running. Start it with "raven up".'));
      const id = next++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        write(socket, { id, method, params });
      });
    },
    close() {
      socket.end();
    }
  };
}
