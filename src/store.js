// The node's home directory. Change bodies and evidence live in separate
// append-only files: evidence never holds message text, keys or addresses.
//
//   identity.json   private keys (never leaves the machine)
//   config.json     relay URL and STUN servers, set by a person
//   peers.json      paired peers and their pinned public keys
//   state.json      counters (change sequence, session and link generations)
//   control.token   secret for local control connections
//   changes.jsonl   change bodies, sent and received
//   evidence.jsonl  what happened to each change, without bodies

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity, randomId } from './identity.js';

export function defaultHome() {
  return process.env.RAVEN_HOME ? path.resolve(process.env.RAVEN_HOME) : path.join(os.homedir(), '.raven');
}

// On Windows, replacing a file fails now and then for a few milliseconds
// while another process (a virus scanner, an indexer) still holds the old or
// the new file. Those errors are worth a short wait; any other is not.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRY_WAITS = [5, 10, 20, 40, 80, 160, 200, 200, 200]; // ms: 10 tries, 915 ms of waiting at most
const pause = new Int32Array(new SharedArrayBuffer(4));
// The callers are synchronous, so the wait has to be too.
const waitSync = ms => Atomics.wait(pause, 0, 0, ms);

/**
 * Renames temp over file. On Windows a busy file is tried again for up to
 * about a second. If the rename fails for good, temp is removed so it is not
 * left in the home, and the rename's own error is thrown.
 * rename, wait and platform are there for tests.
 */
export function replaceFile(temp, file, { rename = renameSync, wait = waitSync, platform = process.platform } = {}) {
  for (let tries = 0; ; tries += 1) {
    try {
      rename(temp, file);
      return;
    } catch (error) {
      if (platform !== 'win32' || !BUSY.has(error.code) || tries >= RETRY_WAITS.length) {
        try {
          rmSync(temp, { force: true });
        } catch {
          // The original error matters more than a temp file that could not be removed.
        }
        throw error;
      }
      wait(RETRY_WAITS[tries]);
    }
  }
}

function writeJson(file, value, secret = false) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: secret ? 0o600 : 0o644 });
  replaceFile(temp, file);
  if (secret && process.platform !== 'win32') chmodSync(file, 0o600);
}

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readLines(file, unterminated) {
  if (!existsSync(file)) return [];
  const contents = readFileSync(file, 'utf8');
  if (contents && !contents.endsWith('\n')) unterminated.add(file);
  const out = [];
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A torn last line after a crash: skip it.
    }
  }
  return out;
}

export class Store {
  #unterminated = new Set();

  constructor(home) {
    this.home = path.resolve(home);
    this.file = name => path.join(this.home, name);
  }

  exists() {
    return existsSync(this.file('identity.json'));
  }

  init({ label, relay = null, stun = [] }) {
    if (this.exists()) throw new Error(`A Raven node already exists in ${this.home}.`);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const identity = createIdentity(label);
    writeJson(this.file('identity.json'), identity, true);
    writeFileSync(this.file('control.token'), `${randomId(32)}\n`, { mode: 0o600 });
    writeJson(this.file('config.json'), { relay, stun });
    writeJson(this.file('peers.json'), { peers: [] });
    writeJson(this.file('state.json'), { seq: 0, sessionGen: 0, linkGen: {} });
    return identity;
  }

  load() {
    if (!this.exists()) throw new Error(`No Raven node in ${this.home}. Run "raven init --label <name>" first.`);
    this.#unterminated.clear();
    return {
      identity: readJson(this.file('identity.json')),
      config: readJson(this.file('config.json'), { relay: null, stun: [] }),
      peers: readJson(this.file('peers.json'), { peers: [] }).peers,
      state: readJson(this.file('state.json'), { seq: 0, sessionGen: 0, linkGen: {} }),
      changes: readLines(this.file('changes.jsonl'), this.#unterminated),
      evidence: readLines(this.file('evidence.jsonl'), this.#unterminated)
    };
  }

  token() {
    return readFileSync(this.file('control.token'), 'utf8').trim();
  }

  saveConfig(config) { writeJson(this.file('config.json'), config); }
  savePeers(peers) { writeJson(this.file('peers.json'), { peers }); }
  saveState(state) { writeJson(this.file('state.json'), state); }
  // Separate a final line left by a stopped writer from the next record. A
  // read-only load (e.g. raven config) must never edit a running node's logs.
  #append(name, value) {
    const file = this.file(name);
    const line = JSON.stringify(value);
    const prefix = this.#unterminated.has(file) ? '\n' : '';
    this.#unterminated.add(file);
    appendFileSync(file, `${prefix}${line}\n`, { mode: 0o600 });
    this.#unterminated.delete(file);
  }
  appendChange(change) { this.#append('changes.jsonl', change); }
  appendEvidence(event) { this.#append('evidence.jsonl', event); }
}
