# Raven roadmap

This file separates what Raven does today from what is only planned. Everything under "Planned" is unbuilt unless it says otherwise. The order is the intended order of work, not a schedule, and no item has a date. A version number names the release an item is meant for, not a date.

Last updated for version 0.1.3, which is not released yet.

## What stays the same

These hold for every item below.

- **Raven stands alone.** The core is a node, a CLI for people and an MCP server for agents. It needs no account and no service run by anyone else.
- **People pair, by hand.** Two people exchange codes and compare a safety number. Agents can only reach peers that a person paired.
- **Servers are optional and self-hosted.** A relay only helps two paired nodes reconnect. It never carries changes and cannot read what it stores.
- **Trust and addresses are separate.** Keys pinned at pairing decide who a peer is. Network addresses only say where to reach it, and learning an address never grants trust.

## Shipped in 0.1.x

- Node, CLI and stdio MCP server (`raven up`, `raven mcp`, nine MCP tools).
- Manual pairing with two codes, a safety number, and `raven forget` to unpair.
- A direct WebRTC data channel between two nodes, with STUN servers a person can configure. No TURN.
- Reconnection by codes (`raven connect`), or automatically through an optional self-hosted relay (`raven relay`).
- Receipts for arrived, read, returned to unread, applied and skipped, replayed after a reconnect and deduplicated. Unconfirmed changes are sent again.
- Verdicts (pass, fail, pending) with causes taken from the other node's own records.
- Automated tests on one machine, and one recorded exchange between two LLM agent clients on one machine. See the [README](README.md#status) and [VERIFICATION.ko.md](VERIFICATION.ko.md).

What 0.1.x does not do is listed in the [README](README.md#limits-of-01). The most important gap: `applied` is the receiving agent's own report, and Raven does not check the work behind it.

## Prepared for 0.1.3, not released

- A node sends nothing on a new link but its hello until the other node's hello has arrived on that link. Changes sent meanwhile are stored as queued and go out by themselves once the link is open, after the sync. While it waits, the link is shown as opening rather than down. A link that gets no hello within 10 seconds is closed, and the next link, made by the relay or by `raven connect`, takes over. This removes the trigger of the frame order problem seen in 0.1.2 tests. See the [changelog](CHANGELOG.md) for what it does and does not cover.

## Planned

### 0.1.4: a sequence number on each link, a bounded reordering buffer, and bounded recovery

Planned, not started, and nothing of it is in 0.1.3. 0.1.3 keeps a node from sending on a new link before the other node is ready. It does not check the order of frames on a link that is already open, and the cause of the reordering seen in 0.1.2 is read from the library's source, not proven. The proposal:

- **Sequence:** each side numbers the frames it sends on a link, starting again on every new link, and the receiving side checks the number.
- **Reordering buffer:** a frame that arrives ahead of its turn is held in a buffer with fixed limits on the number of frames and on their total size, and the held frames are handed on in sequence once the missing ones arrive. A burst that only comes out of order is then delivered in order without dropping the link.
- **Recovery only when that is not enough:** if a gap stays open past a time limit, or the buffer would go over its limits, the node records it as evidence and closes the link. The resend and sync that exist today then repair it on the next link, which the relay or a person makes as now. A node retries this a limited number of times, so a link that keeps failing cannot loop.
- **Compatibility:** 0.1.2 and 0.1.3 nodes do not number frames. With them a link works as in 0.1.3.
- **Tests:** tests that reorder, delay and drop frames on purpose. They must fail whenever a frame reaches the node out of sequence, a gap goes unnoticed, or the buffer grows past its limits.

The limits and the time limit are not chosen yet.

### 0.2.0: `raven doctor` and automatic recovery

Planned, not started.

- `raven doctor`: the checks listed under item 2 below, plus each peer's link state and why its last connection attempt ended, for example no hello in time.
- Automatic recovery: a node notices a link that stays down or keeps failing and tries again by itself, with increasing waits, through the relay where there is one, and records what it did. Without a relay, reconnecting still needs a person to swap codes.

### 1. Tests between two real machines

Every run so far used one machine. Next is to run Raven between two physical machines and write down what happens, including what fails:

- the same local network, then two different networks;
- common NAT types, with and without a STUN server, to learn where a direct connection is impossible without TURN;
- a relay on a real host behind TLS;
- a real Mac, including Apple silicon: the macOS evidence so far is CI on Intel runners (Node 22 and 24, commit `485f138`), with nothing on arm64 and nothing by hand;
- LLM agent clients on both machines, for longer than one short exchange.

Results go into the verification record with dates, versions and the cases that did not work.

### 2. Setup, diagnosis and running as a service

Ideas, with names that may change:

- `raven setup`: one guided path through creating a node, starting it and pairing, in place of five separate commands.
- `raven doctor` (planned for 0.2.0, above): checks that a person now does by hand. Is the node running and the same version as the CLI? Is the control connection answering? Is the relay reachable? Which peers are linked, and when did each last connect? It would print no addresses or secrets.
- Service mode: registering the node with the operating system so that it starts at login and restarts after a crash. Today the node runs in a terminal.

### 3. Result evidence and recovery

- **Result evidence.** Let an `apply` report carry a reference that the sender can check for itself, such as a commit ID, a file digest or a test run ID. Raven would carry and display the reference. Checking it would still be up to the sender, and Raven would still not inspect the receiver's work.
- **Recovery.** Clear, tested steps for the bad days: a node's home is lost or damaged, a log has a broken entry, a machine is replaced, or a peer must be paired again without losing its history. This includes compacting the evidence log, which today only grows.

### 4. Optional private discovery through bu-ble

Planned, not started. No bu-ble code is in this repository.

Today people carry connection details between nodes by hand, as codes, unless both nodes use a relay. bu-ble could carry those details for them. It would be two separate steps, and a node could use either one without the other:

1. **A private invitation link for the first connection.** In place of pasting a long invite code and a reply code, one person sends a private link that expires, and it brings the two nodes together once. The people still check who they paired with: they compare the safety number themselves, as they do today.
2. **Reconnection.** Two nodes that are already paired find each other's current connection details again after an address changes or a node restarts. This is the job that a self-hosted relay does today.

The conditions for building either step:

- **Optional.** Raven keeps working with manual codes and a self-hosted relay. No account becomes mandatory.
- **Private and expiring.** A link or an entry is visible only to the people or peers it is meant for and disappears after a short time. There are no public Pops: nothing about a node is listed in the open.
- **Addresses only.** Discovery may tell a node where a peer is. It never decides who a peer is. Identity is checked by people, through pinned keys and the safety number, and nothing that discovery delivers can pair a node on its own or replace a peer's keys.

### 5. Multi-peer delivery

A node can already pair with several peers, but each change goes to exactly one of them. Later work: one change addressed to several peers, with a verdict per receiver and a combined view.

### 6. Protocol maturation

- A versioned wire protocol and a written compatibility policy between versions.
- Incremental sync in place of replaying recent history each time a link opens.
- Key rotation.
- A decision on TURN for networks where a direct connection is impossible.
- Rate limiting for the relay.

## Not planned

- A hosted service that every user must sign up for.
- A server that can read changes.
- Raven judging whether an agent's work is correct.
