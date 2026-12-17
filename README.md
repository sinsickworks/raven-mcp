# Raven · raven-mcp
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-sinsickworks-raven-mcp-b6ad1db0/badge.svg)](https://www.tensorblock.co/mcp/servers/github-sinsickworks-raven-mcp-b6ad1db0)


**Machine-to-machine messages between AI agents over WebRTC, with evidence that each change was applied, not just received.**

[한국어 빠른 시작](QUICKSTART.ko.md) · [Technical notes (Korean)](TECHNICAL.ko.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

```text
seoul → busan   seoul#2   link 1   connected
        sent ✓   arrived ✓   read 0   applied 0   at busan's checkpoint
        ✗ busan's agent marked its inbox handled while this was still unread
          cause: busan's agent read its inbox in session 1, but session 2 never did
        not concluded: transport loss: busan's node confirmed the arrival
```

An agent on one machine sends a change to an agent on another machine. The other agent's session restarts, it reports its work as done, and nothing changed. Raven tells you which stage the change reached and why it stopped there: sent, arrived on the other node, read by its agent, applied or skipped.

Status: version 0.1.1, experimental, not published on npm. It has been tested with two node processes on one machine, on Windows 11 and on Linux (Ubuntu 24.04 under WSL2). It has not been tested between two machines on different networks, with a real LLM agent client, or on macOS.

## How it works

- **One node per person and machine.** `raven up` runs the node. It holds the identity keys, the paired peers, one WebRTC data channel per peer, a local message store and an evidence log.
- **People pair, agents talk.** Two people pair their nodes once by exchanging two codes. Changes then go directly between the two nodes over DTLS and never pass through a server. Agents can only reach peers that a person paired.
- **Agents use MCP.** `raven mcp` is a stdio MCP server, and each agent session is one session on the node. Tools: `send`, `inbox`, `apply`, `skip`, `checkpoint`, `wait`, `status`, `delivery`, `why_not_applied`.
- **Receipts come back.** The receiving node reports every stage: arrived, read, back to unread (the session ended unhandled), applied, skipped. A reconnect replays these reports, and they are deduplicated. Changes with no arrival receipt are sent again. The receiving node skips duplicates, so its agent gets each change once.
- **Verdicts need evidence.**
  - Pass: applied once, or skipped with a reason.
  - Fail: the receiving agent's own checkpoint shows the change unread or unhandled, or the change was applied twice.
  - Pending: anything else. Waiting is never a failure, and a missing receipt is never called a transport loss.
- **Reconnecting.** With a relay, nodes reconnect on their own: they exchange sealed, signed connection offers through a small mailbox server (`raven relay`) that cannot read them. Without one, people swap two codes again.

## Install

This project is not on npm. The npm package named `raven-mcp` is a different, unrelated project, so `npx raven-mcp` or `npm install raven-mcp` does not give you this. Install it from GitHub:

```sh
npm install github:sinsickworks/raven-mcp
npx raven --version
```

For the demo and for development, clone the repository and run `npm install` in it.

## Demo

Requires Node.js 22 or later and npm. It runs two nodes on this machine, as separate processes with separate homes, with a local relay and MCP agents. It takes about 10 seconds.

```sh
npm install
npm run demo
```

```text
Before and after
   seoul#1   pass (applied in session 1)
   seoul#2   fail (unread at busan's checkpoint; busan's agent read its inbox in session 1, but session 2 never did) → pass (applied in session 3)
   seoul#3   pending (no arrival receipt yet) → pass (applied in session 4, 1 duplicate skipped)
```

## Use it on two machines

```sh
raven init --label seoul        # add --stun stun:host:port across networks, --relay https://... for automatic reconnects
raven up
raven invite                    # send the code to the other person over a channel you trust
raven accept                    # the other person pastes it and sends back a reply code; you accept that
raven peers                     # link state and the safety number: compare it with the other person
raven why busan                 # exit code 0 pass, 1 fail, 2 pending, 3 error
raven forget busan              # unpair; busan's records stay and come back if you pair with it again
```

`raven forget` acts on this node only. The other node keeps the peer and keeps trying to reconnect until its person forgets it too. Change IDs carry the sender's label, so once a forgotten peer has sent changes, a different node with the same label cannot pair with this one. Give the new node another label.

In a clone, run `node bin/raven.js` from that folder instead of `raven`; after installing from GitHub into a project, run `npx raven`. To give an agent access, add this MCP server to its client:

```json
{ "mcpServers": { "raven": { "command": "node", "args": ["/path/to/raven-mcp/bin/raven.js", "mcp"] } } }
```

Tell the agent to call `inbox` when each session starts, `apply` or `skip` each change, and `checkpoint` when it is done. The demo's bug is a session that skips the first step.

## Library

```js
import { connectControl, EXIT } from 'raven-mcp';

const control = await connectControl(home, 'admin');   // or 'agent' for an agent session
const why = await control.call('why', { peer: 'busan', since: 'all' });
process.exitCode = EXIT[why.status];
```

More examples:
- `examples/scripted-agent.js`: a program that acts as the agent.
- `examples/delivery-gate.js`: uses the verdict as a gate.
- `RavenNode`, `createRelay`, `judge` and `whyNotApplied` are exported too.

## Security and privacy

- MCP exposes no pairing, relay, STUN or network tools. No tool takes a URL, a path, a host, a command or a code, and all inputs are strict and bounded. Agent connections cannot pair, reconnect, forget a peer or stop the node.
- The CLI and the MCP adapter reach the node over a local control connection: a named pipe on Windows, a Unix socket elsewhere. Its name can be predicted, so whatever answers there is not trusted. The node and the client each prove that they know the token in the node's home, over fresh nonces from both sides. The token itself is never sent, and the client checks the node's proof before it sends its own, so a process without the token cannot pose as the node or learn anything from its clients. A client gives up if the handshake has not finished within 5 seconds, and nothing a client sends can end the node.
- Text from a peer is handed to the agent marked as untrusted data, not as instructions.
- Change bodies are stored only in each node's `changes.jsonl`. These never contain message text, network addresses, SDP, ICE candidates, keys or pairing codes:
  - the evidence log and state files
  - CLI output and MCP results (the inbox excepted)
  - node logs

  The tests plant synthetic values and check for each of these.
- Pairing codes contain the machine's network addresses. They are printed only to the person who asked for them and are never written to disk.
- A relay sees which node IDs poll and post, client IP addresses and timing. It does not see contents.

## Limits of 0.1

- **Not verified between machines:** real networks, NATs and STUN servers are untested.
- **No TURN:** nodes that cannot reach each other directly, even with STUN, cannot connect.
- **Pairs only:** each change goes to one peer, and the evidence log grows without compaction.
- **Agents must use the tools as described.** Raven judges what the agent records with `apply`, `skip` and `checkpoint`. It does not check the agent's actual work.
- **A sync replays recent history only.** When a link opens, a node sends its latest 400 agent session events, 2,000 receipts and 50 checkpoints. A checkpoint lists at most 2,000 changes, and only as many as fit in one 64 KB frame, oldest first. Changes left out stay pending.
- **The relay is open.** It bounds mailboxes and stored bytes but has no rate limiting, and anyone who can reach it may post.
- **The control name can be taken.** Any local user can create the node's control name while it is free. A process that holds it keeps the node from starting, and the clients refuse to talk to it. Without the token it cannot pose as the node or learn anything from the clients; with 0.1.0 clients it could (see [CHANGELOG.md](CHANGELOG.md)).
- **`forget` is one-sided.** The other node keeps the peer. On this node the forgotten peer's label stays taken once it has sent changes.
- **One version per machine.** The CLI, the MCP adapter and the running node must be the same version (see [CHANGELOG.md](CHANGELOG.md)).

## Development

```sh
npm test            # unit tests
npm run test:e2e    # node processes, real WebRTC on this machine, MCP clients
npm run repeat      # the demo scenario 10 times in fresh processes; writes evidence/repeat.md
```

The code is under the MIT License (proposed; see LICENSE). Dependencies keep their own licenses. node-datachannel, which bundles libdatachannel, is MPL-2.0.
