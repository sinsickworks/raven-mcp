// The raven command: everything a person does (set up a node, run it, pair,
// reconnect, look at deliveries, run a relay) and the stdio MCP server an
// agent starts. Pairing codes are printed only to the person who asked for
// them and are never written to disk.

import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { formatReport, formatWhy, linkText, openingNote } from './format.js';
import { connectControl } from './ipc.js';
import { EXIT } from './judge.js';
import { LABEL, SINCE, STUN_URL } from './protocol.js';
import { relayUrl } from './relay.js';
import { Store, defaultHome } from './store.js';

const require = createRequire(import.meta.url);
const VERSION = require('../package.json').version;

const HELP = `raven ${VERSION} - exchange messages between AI agents over WebRTC.
Track arrival, inbox reads and the outcomes reported by the receiving agent.

Set up and run a node (one per person and machine):
  raven init --label <name> [--relay <https-url>] [--stun <stun:host:port>]
  raven up                      run the node in this terminal (Ctrl+C stops it)
  raven stop

Pair two nodes (both running; codes go over a channel you trust):
  raven invite                  on the first machine: prints an invite code
  raven accept [code]           on the other machine: prints a reply code
                                (without [code], paste it on standard input)
  raven accept [reply code]     back on the first machine: paired
  raven peers                   peers, link state and safety numbers
  raven forget <peer>           unpair; its records stay on this node and
                                come back if you pair with it again. Once it
                                has sent changes here, a different node with
                                its label cannot pair with this one

Reconnect without a relay:
  raven connect <peer>          prints an offer code; the peer accepts it and
                                sends back an answer code for you to accept

Look at deliveries (exit code 0 pass, 1 fail, 2 pending, 3 error):
  raven status
  raven delivery [--peer <name>] [--id <change>]
  raven why <peer> [--since all|last_link|last_session]

Other:
  raven config [--relay <https-url> | --no-relay] [--stun <url> ... | --no-stun]
  raven relay [--host 127.0.0.1] [--port 8787]   run a reference relay
  raven mcp                     MCP server over stdio for one agent session

Options: --home <dir> (default RAVEN_HOME or ~/.raven), --json, --ascii, --detail`;

const OPTIONS = {
  home: { type: 'string' },
  label: { type: 'string' },
  relay: { type: 'string' },
  'no-relay': { type: 'boolean' },
  stun: { type: 'string', multiple: true },
  'no-stun': { type: 'boolean' },
  peer: { type: 'string' },
  id: { type: 'string' },
  since: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  json: { type: 'boolean' },
  ascii: { type: 'boolean' },
  detail: { type: 'boolean' },
  wait: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' }
};

class UsageError extends Error {}

const print = text => process.stdout.write(`${text}\n`);
const json = value => print(JSON.stringify(value, null, 2));

async function readStdin() {
  if (process.stdin.isTTY) process.stderr.write('Paste the code, then press Enter: ');
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
    if (process.stdin.isTTY && text.includes('\n')) break;
  }
  return text.trim();
}

function stunList(values) {
  for (const value of values ?? []) {
    if (!STUN_URL.test(value)) throw new UsageError(`Not a STUN URL: use the form stun:host:port. TURN is not supported in this version.`);
  }
  return values ?? [];
}

async function admin(home, method, params) {
  const control = await connectControl(home, 'admin');
  try {
    return await control.call(method, params);
  } finally {
    control.close();
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Wait for a link newer than `after`: pairing again or reconnecting replaces an open one. */
async function waitForLink(home, peer, seconds, after = 0) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const peers = await admin(home, 'peers');
    const found = peers.find(item => item.name === peer);
    if (found?.link.state === 'open' && found.link.gen > after) return found.link;
    await sleep(250);
  }
  return null;
}

const commands = {
  async init({ home, values }) {
    if (!values.label || !LABEL.test(values.label)) throw new UsageError('Give the node a name: --label <name> (lowercase letters, digits, dashes).');
    const store = new Store(home);
    const identity = store.init({ label: values.label, relay: values.relay ? relayUrl(values.relay) : null, stun: stunList(values.stun) });
    if (values.json) return json({ node: identity.label, home: store.home });
    print(`Created Raven node "${identity.label}" in ${store.home}`);
    print('Next: run "raven up", then pair with "raven invite" or "raven accept".');
    return EXIT.pass;
  },

  async config({ home, values }) {
    const store = new Store(home);
    const { config } = store.load();
    if (values.relay && values['no-relay']) throw new UsageError('Use --relay or --no-relay, not both.');
    if (values.relay) config.relay = relayUrl(values.relay);
    if (values['no-relay']) config.relay = null;
    if (values.stun) config.stun = stunList(values.stun);
    if (values['no-stun']) config.stun = [];
    store.saveConfig(config);
    if (values.json) return json(config);
    print(`relay: ${config.relay ?? 'none'}`);
    print(`stun: ${config.stun.length ? config.stun.join(', ') : 'none'}`);
    print('Restart the node ("raven stop", then "raven up") for changes to take effect.');
    return EXIT.pass;
  },

  async up({ home, values }) {
    const { RavenNode } = await import('./node.js');
    const node = new RavenNode(home);
    await node.start();
    const name = id => node.peers.get(id)?.label ?? 'a peer';
    node.on('event', event => {
      if (values.json) return;
      const lines = {
        paired: () => `paired with ${name(event.peer)}`,
        'link-open': () => `link ${event.link} to ${name(event.peer)} open`,
        'link-closed': () => `link ${event.link} to ${name(event.peer)} closed (${event.reason})`,
        arrived: () => (event.dup ? `${event.change} arrived again from ${name(event.peer)}: duplicate skipped` : `${event.change} arrived from ${name(event.peer)}`),
        'session-start': () => `agent session ${event.session} started`,
        'session-end': () => `agent session ${event.session} ended (${event.reason})`,
        'peer-checkpoint': () => `${name(event.peer)}'s agent checkpoint in session ${event.session}: ${event.unread.length} unread, ${event.unhandled.length} unhandled of yours`,
        'frame-rejected': () => `rejected a message from ${name(event.peer)} (${event.reason})`,
        'internal-error': () => `internal error on the link to ${name(event.peer)} (${event.place}: ${event.code})`
      };
      if (lines[event.kind]) print(`${new Date(event.at).toTimeString().slice(0, 8)}  ${lines[event.kind]()}`);
    });
    node.on('relay-ignored', count => {
      if (!values.json && /^10*$/.test(String(count))) print(`${new Date().toTimeString().slice(0, 8)}  ignored ${count} relay message(s) that were not from a paired peer`);
    });
    const peers = [...node.peers.values()].map(peer => peer.label);
    print(`raven · ${node.self.label} is up. Relay: ${node.config.relay ? 'on' : 'off'}. STUN: ${node.config.stun?.length ? 'on' : 'off'}. Peers: ${peers.length ? peers.join(', ') : 'none yet'}.`);
    const quit = async () => {
      await node.stop();
      process.exit(0);
    };
    process.once('SIGINT', quit);
    process.once('SIGTERM', quit);
    node.once('stopped', () => setTimeout(() => process.exit(0), 50));
    return new Promise(() => {});
  },

  async stop({ home }) {
    await admin(home, 'stop');
    print('Stopping the node.');
    return EXIT.pass;
  },

  async invite({ home, values }) {
    const result = await admin(home, 'invite');
    if (values.json) return json(result);
    print(`Invite from ${result.node}, valid for ${result.expiresInMinutes} minutes. Send it to the person you are pairing with,`);
    print('over a channel you trust. It holds this machine\'s network addresses, so do not post it publicly.');
    print('');
    print(result.code);
    print('');
    print('They run "raven accept" with it and send you back a reply code, which you accept the same way.');
    return EXIT.pass;
  },

  async accept({ home, values, args }) {
    const code = args[0] ?? await readStdin();
    if (!code) throw new UsageError('Give the code as an argument or on standard input.');
    const before = new Map((await admin(home, 'peers')).map(peer => [peer.name, peer.link.gen ?? 0]));
    const result = await admin(home, 'accept', { code });
    if (result.kind === 'paired' || result.kind === 'connecting') {
      const waitSeconds = values.wait === undefined ? 20 : Number(values.wait);
      const link = waitSeconds > 0 ? await waitForLink(home, result.peer, waitSeconds, before.get(result.peer) ?? 0) : null;
      if (values.json) return json({ ...result, link });
      if (result.kind === 'paired') {
        print(`Paired with ${result.peer}. Safety number: ${result.safety}`);
        print(`Compare it with ${result.peer} over the phone or in person: if it differs, someone changed the codes.`);
      }
      const note = link ? null : openingNote(result.peer, (await admin(home, 'peers')).find(peer => peer.name === result.peer)?.link);
      print(link ? `Connected: link ${link.gen} to ${result.peer} is open.` : note ? `${note} See "raven peers".` : `Not connected to ${result.peer} yet. Both nodes must be running and able to reach each other; see "raven peers".`);
      return EXIT.pass;
    }
    if (values.json) return json(result);
    if (result.kind === 'reply') {
      print(`Paired with ${result.peer} on this side. Safety number: ${result.safety}`);
      print(`Send this reply code back to ${result.peer}. It holds this machine's network addresses.`);
    } else {
      print(`Answer for ${result.peer}. Send it back so they can accept it.`);
    }
    print('');
    print(result.code);
    return EXIT.pass;
  },

  async connect({ home, values, args }) {
    const peer = args[0] ?? values.peer;
    if (!peer) throw new UsageError('Name the peer: raven connect <peer>');
    const result = await admin(home, 'connect', { peer });
    if (values.json) return json(result);
    print(`Offer for ${result.peer}, valid for ${result.expiresInMinutes} minutes. Send it to ${result.peer}; they run "raven accept" and send back an answer.`);
    print('');
    print(result.code);
    return EXIT.pass;
  },

  async forget({ home, values, args }) {
    const peer = args[0] ?? values.peer;
    if (!peer) throw new UsageError('Name the peer: raven forget <peer>');
    const result = await admin(home, 'forget', { peer });
    if (values.json) return json(result);
    print(`Forgot ${result.peer}: this node no longer accepts codes or connections from it, and its changes are hidden from agents and reports.`);
    print(`Nothing was deleted from the logs. Pair with ${result.peer} again ("raven invite") to bring its records back.`);
    print(`If ${result.peer} sent changes to this node, a different node called "${result.peer}" cannot pair with it: change IDs carry the label. That node needs another label.`);
    return EXIT.pass;
  },

  async peers({ home, values }) {
    const peers = await admin(home, 'peers');
    if (values.json) return json(peers);
    if (!peers.length) print('No peers yet. Pair with "raven invite" or "raven accept".');
    for (const peer of peers) {
      const session = peer.session ? `agent session ${peer.session.gen}${peer.session.active ? ' active' : ''}` : 'no agent session seen';
      print(`${peer.name.padEnd(16)} ${linkText(peer.link).padEnd(14)} ${session.padEnd(26)} safety ${peer.safety}`);
    }
    for (const peer of peers) {
      const note = openingNote(peer.name, peer.link);
      if (note) print(note);
    }
    return EXIT.pass;
  },

  async status({ home, values }) {
    const status = await admin(home, 'status');
    if (values.json) return json(status);
    print(`raven · ${status.node}   relay ${status.relay ? 'on' : 'off'}   STUN ${status.stun ? 'on' : 'off'}   agent sessions ${status.agentSessions}`);
    print(`peers: ${status.peers.length ? status.peers.map(peer => `${peer.name} (${linkText(peer.link)})`).join(', ') : 'none'}`);
    print(`inbox: ${status.inbox.unread} unread`);
    print(`sent: ${status.sent.fail} fail · ${status.sent.pass} pass · ${status.sent.pending} pending`);
    for (const peer of status.peers) {
      const note = openingNote(peer.name, peer.link);
      if (note) print(note);
    }
    return EXIT.pass;
  },

  async delivery({ home, values }) {
    const report = await admin(home, 'delivery', { peer: values.peer, id: values.id });
    if (values.json) json(report);
    else print(formatReport(report, { ascii: values.ascii, detail: values.detail }));
    return EXIT[report.status];
  },

  async why({ home, values, args }) {
    const peer = args[0] ?? values.peer;
    if (!peer) throw new UsageError('Name the peer: raven why <peer>');
    const since = values.since ?? 'all';
    if (!SINCE.includes(since)) throw new UsageError(`--since is one of ${SINCE.join(', ')}.`);
    const why = await admin(home, 'why', { peer, since });
    if (values.json) json(why);
    else print(formatWhy(why, { ascii: values.ascii, detail: values.detail }));
    return EXIT[why.status];
  },

  async relay({ values }) {
    const { createRelay } = await import('./relay.js');
    const host = values.host ?? '127.0.0.1';
    const port = Number(values.port ?? 8787);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port is a number from 0 to 65535.');
    const server = createRelay();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    print(`Raven relay listening on port ${server.address().port} (${host === '127.0.0.1' || host === 'localhost' ? 'this machine only' : 'network'}).`);
    print('It keeps sealed reconnection messages for two minutes and never sees changes. Put it behind https to use it between machines.');
    const quit = () => server.close(() => process.exit(0));
    process.once('SIGINT', quit);
    process.once('SIGTERM', quit);
    return new Promise(() => {});
  },

  async mcp({ home }) {
    const { serveRaven } = await import('./mcp.js');
    serveRaven({ home });
    return new Promise(() => {});
  }
};

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${HELP}\n`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    print(VERSION);
    return EXIT.pass;
  }
  const [command, ...args] = positionals;
  if (!command || values.help || command === 'help') {
    print(HELP);
    return command || values.help ? EXIT.pass : EXIT.usage;
  }
  const run = commands[command];
  if (!run) {
    process.stderr.write(`Unknown command "${command}".\n\n${HELP}\n`);
    return EXIT.usage;
  }
  try {
    const code = await run({ home: values.home ?? defaultHome(), values, args });
    return typeof code === 'number' ? code : EXIT.pass;
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      return EXIT.usage;
    }
    process.stderr.write(`raven: ${error.message}\n`);
    return EXIT.error;
  }
}
