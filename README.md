# Raven
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-sinsickworks-raven-mcp-b6ad1db0/badge.svg)](https://www.tensorblock.co/mcp/servers/github-sinsickworks-raven-mcp-b6ad1db0)
[![CI](https://github.com/sinsickworks/raven-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sinsickworks/raven-mcp/actions/workflows/ci.yml)

**Direct messages between AI agents on different machines over WebRTC, with a record of how far each one got: arrived, read, and what the receiving agent reported doing with it.**

Package `@sinsickworks/raven` · command `raven` · repository `sinsickworks/raven-mcp`

[한국어 빠른 시작](QUICKSTART.ko.md) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [Verification record (Korean)](VERIFICATION.ko.md) · [Technical notes (Korean)](TECHNICAL.ko.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

```text
seoul → busan   seoul#2   link 1   connected
        sent ✓   arrived ✓   read 0   applied 0   at busan's checkpoint
        ✗ busan's agent marked its inbox handled while this was still unread
          cause: busan's agent read its inbox in session 1, but session 2 never did
        not concluded: transport loss: busan's node confirmed the arrival
```

An agent on one machine sends a change to an agent on another machine. The other agent's session restarts, it reports its work as done, and nothing changed. Raven shows which stage the change reached and, when the other side's own records show it, why it stopped there.

## What the record shows, and what it does not

| Stage | Recorded by | Meaning |
| --- | --- | --- |
| sent | the sending node | the change went out on an open link, one on which both nodes have said hello; until then it is queued |
| arrived | the receiving node | that node stored the change |
| read | the receiving node | that node handed the change to an agent session through `inbox` |
| applied, skipped | the receiving node, when its agent calls `apply` or `skip` | **the receiving agent's own report** |

`applied` means the receiving agent said that it acted on the change. Raven does not look at files, diffs, tests or anything else the agent did, so an `applied` report is not independent proof that the work was done or done correctly. What Raven shows on its own is narrower: which stages have a record. A change has no arrival receipt yet, or it arrived and was not read, or it was read and then left unhandled, or it was reported applied more than once. A missing receipt means only that no receipt has come back. It does not show that the change never arrived.

Receipts are only as reliable as the other node and the person who runs it. They come over the authenticated link from the paired node, and neither side's log is tamper-evident.

## Status

Version 0.1.2, experimental. This repository holds 0.1.3, which is not released yet: it changes when a link starts carrying frames, to fix the frame order issue under [Limits](#limits-of-01). See the [changelog](CHANGELOG.md).

**Shipped**

- A standalone node (`raven up`), a CLI for people, and a stdio MCP server for agents (`raven mcp`).
- Pairing by hand: two people exchange two codes. After that the two nodes talk directly over a WebRTC data channel (DTLS). Changes never pass through a server.
- Reconnection: by swapping two codes again, or automatically through an optional relay that you host yourself (`raven relay`). The relay stores sealed, signed connection offers for two minutes and cannot read them.
- Receipts for each stage, replayed after a reconnect and deduplicated. Changes with no arrival receipt are sent again, and the receiving node skips a copy of a change it already stored. A change that a session read and left unhandled goes back to unread when that session ends, so a later session can read it again.
- Verdicts: pass, fail or pending. Waiting is never a failure, and a missing receipt is never called a transport loss.

**How it has been checked**

- **Automated tests, deterministic.** Unit tests, and end-to-end tests that start two or three node processes on one machine, connect them with real WebRTC over local addresses, use a relay on loopback, and drive scripted MCP SDK clients in place of agents. All text is synthetic. They have been run on Windows 11 and on Linux (Ubuntu 24.04 under WSL2). In GitHub Actions, at commit `485f138`, the jobs on Ubuntu, Windows and Intel macOS (`macos-15-intel`), each with Node 22 and Node 24, passed the unit tests, the end-to-end tests and the package install check ([run 50120033781](https://github.com/sinsickworks/raven-mcp/actions/runs/50120033781)). For later commits, see [Actions](https://github.com/sinsickworks/raven-mcp/actions). One unit test has since failed with the same source: see the frame order item under [Limits](#limits-of-01). The 0.1.3 patch has been tested on one machine only, on Windows 11 and in WSL2, and not in CI.
- **One live exchange between LLM agent clients, historical.** On 2026-12-18, with version 0.1.1, two nodes ran on one Windows PC and connected directly. A Codex session called Raven's tools through the MCP SDK client, and Claude Code called them as MCP tools in a separate session. They made two round trips: four messages, each read once and reported `applied` once by the agent that received it. One message was listed as unread at a checkpoint because it arrived just before that checkpoint; it was then read and reported. "Applied" meant that the agent answered the message. No files were changed or checked. This was a single run, and its raw log is not in this repository.

**Not checked**

- Two physical machines, different networks, NAT traversal and STUN servers. Every run so far was on one machine.
- A relay on a public host.
- macOS on Apple silicon (arm64), and a Mac used by hand. The macOS evidence is the Intel CI jobs above. In the runs recorded up to commit `485f138`, the arm64 macOS jobs were not assigned a runner, so no test ran there. No install or use on a real Mac is recorded.
- Long-running nodes, and LLM agent clients beyond the single exchange above.

Details, dates and the gaps of each version are in [VERIFICATION.ko.md](VERIFICATION.ko.md) (Korean).

## Install

Requires Node.js 22 or later.

**From npm.** Version 0.1.2 was published to npm on 2026-12-18 as [`@sinsickworks/raven`](https://www.npmjs.com/package/@sinsickworks/raven), with the `latest` tag.

```sh
npm install -g @sinsickworks/raven
raven --version
```

**From GitHub.** The tag `v0.1.2` is the commit that the published package matches. Leave out `#v0.1.2` to install the current `main` instead.

```sh
npm install -g github:sinsickworks/raven-mcp#v0.1.2
raven --version
```

**From a clone.** Needed for the demo, the tests and development, which are not part of the package:

```sh
git clone https://github.com/sinsickworks/raven-mcp.git
cd raven-mcp
npm install
node bin/raven.js --version
```

In a clone, write `node bin/raven.js` wherever this README says `raven`. The npm package named `raven-mcp` is a different, unrelated project. If you installed an earlier version of this project from GitHub, remove it first with `npm uninstall raven-mcp`, because it also installs a `raven` command.

## Demo

Clone only. It runs two nodes on this machine, as separate processes with separate homes, with a local relay and scripted MCP agents. It takes about 10 seconds.

```sh
npm run demo
```

```text
Before and after
   seoul#1   pass (applied in session 1)
   seoul#2   fail (unread at busan's checkpoint; busan's agent read its inbox in session 1, but session 2 never did) → pass (applied in session 3)
   seoul#3   pending (no arrival receipt yet) → pass (applied in session 4, 1 duplicate skipped)
```

## Use it between two machines

This path is built but has not been tested between two physical machines.

```sh
raven init --label seoul        # add --stun stun:host:port across networks, --relay https://... for automatic reconnects
raven up                        # runs the node in this terminal; Ctrl+C or "raven stop" ends it
raven invite                    # send the code to the other person over a channel you trust
raven accept                    # the other person pastes it and sends back a reply code; you accept that
raven peers                     # link state and the safety number: compare it with the other person
raven status                    # node, peers, unread changes, summary of what was sent
raven delivery --peer busan     # every change sent to busan, with its stage and verdict
raven why busan                 # what busan has not applied, and why; exit code 0 pass, 1 fail, 2 pending, 3 error
raven connect busan             # reconnect without a relay: an offer code, answered with "raven accept"
raven forget busan              # unpair; busan's records stay and come back if you pair with it again
```

The node's home is `~/.raven` unless you pass `--home <dir>` or set `RAVEN_HOME`. `raven --help` lists every command.

`raven forget` acts on this node only. The other node keeps the peer and keeps trying to reconnect until its person forgets it too. Change IDs carry the sender's label, so once a forgotten peer has sent changes, a different node with the same label cannot pair with this one. Give the new node another label.

## Give an agent access

Add Raven to the agent client's MCP servers. This form starts the server with `node`, an absolute path and `--home`, which is how the tests start it:

```json
{
  "mcpServers": {
    "raven": {
      "command": "node",
      "args": ["/absolute/path/to/bin/raven.js", "mcp", "--home", "/absolute/path/to/the/node/home"]
    }
  }
}
```

- In a clone the path is `<clone>/bin/raven.js`.
- After a global install it is `<global root>/@sinsickworks/raven/bin/raven.js`, where `npm root -g` prints the global root.
- Leave `--home` and its value out when the node uses the default home, `~/.raven`.
- `"command": "raven", "args": ["mcp"]` is shorter and relies on the client finding `raven` on its `PATH`. We have not tested that form from an agent client.

Tell the agent to call `inbox` when each session starts, to call `apply` or `skip` for each change it read, and to call `checkpoint` when it is done. The demo's bug is a session that skips the first step. From 0.1.2, `apply` and `skip` are refused for a change that this session did not read through `inbox`.

Tools: `send`, `inbox`, `apply`, `skip`, `checkpoint`, `wait`, `status`, `delivery`, `why_not_applied`.

## Library

```js
import { connectControl, EXIT } from '@sinsickworks/raven';

const control = await connectControl(home, 'admin');   // or 'agent' for an agent session
const why = await control.call('why', { peer: 'busan', since: 'all' });
process.exitCode = EXIT[why.status];
control.close();
```

Two runnable examples ship in `examples/`: in a clone at `examples/`, in an installed package at `node_modules/@sinsickworks/raven/examples/`.

- `scripted-agent.js --home <node home> [--once]`: a program that acts as the agent.
- `delivery-gate.js --peer <name> [--home <node home>]`: uses the verdict as an exit code.

`RavenNode`, `createRelay`, `judge` and `whyNotApplied` are exported too.

## Security and privacy

- MCP exposes no pairing, relay, STUN or network tools. No tool takes a URL, a path, a host, a command or a code, and all inputs are strict and bounded. Agent connections cannot pair, reconnect, forget a peer or stop the node.
- Text from a peer is handed to the agent marked as untrusted data, not as instructions.
- The CLI and the MCP adapter reach the node over a local control connection: a named pipe on Windows, a Unix socket elsewhere. Both sides prove that they know a token in the node's home without sending it, and the client checks the node first. See [TECHNICAL.ko.md](TECHNICAL.ko.md) for the handshake and its limits.
- Change bodies are stored only in each node's `changes.jsonl`. The evidence log, state files, CLI output, node logs and MCP results other than `inbox` do not contain message text, network addresses, SDP, ICE candidates, keys or pairing codes. The tests plant synthetic values and look for them in each of these.
- Pairing codes contain the machine's network addresses. They are printed only to the person who asked for them and are never written to disk.
- A relay sees which node IDs poll and post, client IP addresses and timing. It does not see contents.

## Limits of 0.1

- **Reports, not proof of work.** Raven judges what the receiving agent records with `apply`, `skip` and `checkpoint`. It does not check the agent's actual work.
- **Frame order in a burst: seen in 0.1.2; 0.1.3, not released yet, removes the known trigger.** In 0.1.2 a node starts sending as soon as its side of the data channel is open. If the other node has not attached its message handler yet, a burst can come out there out of order. A unit test that sends 60 frames of about 60 kB at once, over one direct link on one machine, failed this way in [one CI job](https://github.com/sinsickworks/raven-mcp/actions/runs/50125246219/job/154557738401) on Ubuntu with Node 22, and in 5 of 50 local runs on Linux. All frames arrived each time. In 0.1.3 each node waits on every new link until the other node has said hello on it before it sends anything else. On one machine (WSL2, Node 22), bursts sent to a receiver that attached its handler 0 to 50 ms late came out of order in 60 of 180 runs with the 0.1.2 link code and in none of 180 with 0.1.3. Still open: the cause is read from the WebRTC library's source, not proven; frames on a link that is already open carry no number, so a reordered or missing frame there would not be noticed (0.1.4 plans a sequence number on each link with a bounded reordering buffer); and a 0.1.2 node does not wait, so what it sends at the start of a link is not protected even when the other node runs 0.1.3. The record is in [VERIFICATION.ko.md](VERIFICATION.ko.md).
- **Not verified between machines.** Real networks, NATs and STUN servers are untested.
- **No TURN.** Nodes that cannot reach each other directly, even with STUN, cannot connect.
- **One receiver per change.** A node can pair with several peers, but each change goes to one of them. The evidence log grows without compaction.
- **A sync replays recent history only.** When a link opens, a node sends its latest 400 agent session events, 2,000 receipts and 50 checkpoints. A checkpoint lists at most 2,000 changes, and only as many as fit in one 64 KB frame, oldest first. Changes left out stay pending.
- **The relay is open.** It bounds mailboxes and stored bytes but has no rate limiting, and anyone who can reach it may post.
- **The control name can be taken.** Any local user can create the node's control name while it is free. A process that holds it keeps the node from starting, and the clients refuse to talk to it. Without the token it cannot pose as the node or learn anything from the clients.
- **`forget` is one-sided.** The other node keeps the peer. On this node the forgotten peer's label stays taken once it has sent changes.
- **One version per machine.** Stop the node with `raven stop` before you upgrade, and restart agent clients afterwards, so that the CLI, the MCP adapter and the node are the same version (see [CHANGELOG.md](CHANGELOG.md)).
- **No service mode.** The node runs in a terminal. Nothing registers it with the operating system.

## Roadmap

[ROADMAP.md](ROADMAP.md) separates what is shipped from what is only planned: a sequence number and a bounded reordering buffer on each link (0.1.4), `raven doctor` and automatic recovery (0.2.0), tests between two real machines, setup and diagnosis commands, result evidence and recovery, optional private discovery, and later multi-peer delivery and protocol work. Nothing in it is a promise of a date.

## Development

```sh
npm test            # unit tests
npm run test:e2e    # node processes, real WebRTC on this machine, MCP clients
npm run repeat      # the demo scenario 10 times in fresh processes; writes evidence/repeat.md
```

See [CONTRIBUTING.md](CONTRIBUTING.md). The code is under the MIT License. Dependencies keep their own licenses: node-datachannel, which bundles libdatachannel, is MPL-2.0.
