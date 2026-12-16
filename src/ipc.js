// Local control connection between the running node and the processes that
// use it on the same machine: the CLI (role "admin") and the MCP adapter that
// an agent session starts (role "agent", one session per connection).
// Newline-delimited JSON over a named pipe (Windows) or a Unix socket, and the
// first line must present the token from the node's home.

import { createHash } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sameText } from './identity.js';
import { Store } from './store.js';

const MAX_LINE = 512 * 1024;

export function controlPath(home) {
  const resolved = path.resolve(home);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return process.platform === 'win32' ? `\\\\.\\pipe\\raven-${hash}` : path.join(os.tmpdir(), `raven-${hash}.sock`);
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

/**
 * handlers.open(role) -> context, handlers.call(context, method, params) -> result,
 * handlers.close(context).
 */
export async function serveControl(home, token, handlers) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    let context = null;
    sockets.add(socket);
    lines(socket, async line => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (!context) {
        const role = message.role === 'admin' || message.role === 'agent' ? message.role : null;
        if (!role || !sameText(message.token ?? '', token)) {
          write(socket, { ok: false, error: 'unauthorized' });
          socket.end();
          return;
        }
        context = handlers.open(role);
        write(socket, { ok: true, ...context.hello });
        return;
      }
      const { id, method, params } = message;
      try {
        write(socket, { id, result: await handlers.call(context, String(method), params ?? {}) });
      } catch (error) {
        write(socket, { id, error: { code: error.code ?? 'failed', message: error.message } });
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      if (context) handlers.close(context);
    });
  });
  const where = controlPath(home);
  if (process.platform !== 'win32' && existsSync(where)) {
    // A socket file left by a node that crashed: remove it only if nobody answers.
    const alive = await new Promise(resolve => {
      const probe = net.connect(where);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => resolve(false));
    });
    if (alive) throw new Error('A Raven node is already running for this home.');
    unlinkSync(where);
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

export async function connectControl(home, role) {
  const store = new Store(home);
  if (!store.exists()) throw new ControlError('no-node', `No Raven node in ${store.home}. Run "raven init --label <name>" first.`);
  const token = store.token();
  const socket = net.connect(controlPath(home));
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', () => reject(new ControlError('not-running', 'The Raven node is not running. Start it with "raven up".')));
  });
  const pending = new Map();
  let hello;
  let next = 1;
  let closed = false;
  const ready = new Promise((resolve, reject) => { hello = { resolve, reject }; });
  lines(socket, line => {
    const message = JSON.parse(line);
    if (hello) {
      const { resolve, reject } = hello;
      hello = null;
      if (message.ok) resolve(message);
      else reject(new ControlError('unauthorized', 'The node refused the control token.'));
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new ControlError(message.error.code, message.error.message));
    else waiter.resolve(message.result);
  });
  socket.on('close', () => {
    closed = true;
    hello?.reject(new ControlError('closed', 'The node closed the connection.'));
    for (const waiter of pending.values()) waiter.reject(new ControlError('closed', 'The Raven node stopped.'));
    pending.clear();
  });
  socket.on('error', () => {});
  write(socket, { role, token });
  const info = await ready;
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
