# Changelog

## 0.1.1

### Fixed

- `npm test` failed on a fresh clone. Two store tests could not create their temporary folder until an end-to-end run had created `test-results/`.
- A change could be judged `fail / unread-at-checkpoint` when the receiving node's clock stepped back between its agent's checkpoint and a later read. The judge now orders the facts a peer reports by that peer's own evidence log, and uses the peer's clock only when the log cannot decide.
- Once `maxBoxes` mailboxes had been posted to, a relay refused every new mailbox with 503 until it was restarted, even after every blob had expired. Expired mailboxes are now swept. A new `maxBytes` option (default 64 MiB) bounds the bytes a relay keeps.
- A pairing that was interrupted halfway could not be done again, for example when the inviting node restarted before it accepted the reply. A fresh invite was refused with "Already paired", and only editing `peers.json` helped. Pairing again with the same node now works from a fresh `raven invite`. A reply to an invite that is no longer open now says why and what to do.
- Changes queued during an outage could stay queued after the link came back. This happened when the receiving node held a large backlog of unread changes and many agent checkpoints. The sync sent on the new link went over the 64 KB frame limit, and the error stopped the link from resending anything. Sync and checkpoint frames now always fit. A checkpoint lists at most 2,000 changes, oldest first; the rest stay pending. One failing step no longer stops the others.
- After a large sync, the resend stopped at the first message that the data channel queued, and the remaining changes waited for the next link. It now continues.
- Every `raven` command and the MCP adapter hung when something accepted the connection on the node's control name and never answered. They now give up after 5 seconds with the error `not-answering`, which says that nothing secret was sent.
- On Windows, a `raven` command, an agent's tool call or the start of an agent session could fail at random, for example with "The tool failed unexpectedly. Nothing was sent." The node saves its state files by writing a new copy and renaming it over the old file. Windows refuses that rename for a few milliseconds while another program, such as a virus scanner or an indexer, still has one of the files open. In one measurement this happened about once in ten thousand saves. The node now tries the rename again for up to about a second. If the file is still busy after that, the error is reported as before, and the new copy is removed instead of being left in the node's home.

### Security

- The 0.1.0 CLI and MCP adapter took whatever listened on the node's control name for the node. They sent it the control token as their first line, then their calls, and took its answers as the node's. The name can be predicted from the node's home folder, and any local user can create it while it is free: `/tmp` is writable by everyone, and on Windows any user can create a pipe name that does not exist yet.
  - A process of another local user that took the name before the node started could pose as the node to that person's own CLI and to the agent's MCP adapter.
  - Those clients sent it the token and then their calls, including the text of every change the agent sent.
  - They took its answers as the node's: a made-up inbox for the agent, made-up status and verdicts for the person.
  - The real node could not start while the name was taken ("already running").
  - With default permissions another user cannot write to the real node's socket or pipe on Linux or Windows, so the token did not let that process into the real node. This was read from the permissions, not tried with a second user account. macOS was not checked.
- In 0.1.1 the client first checks that the other side knows the token, without sending it. A process without the token can no longer pose as the node or learn anything from its clients. The node and the client each prove that they know the token, with HMAC-SHA256 over fresh nonces from both sides, and the client checks the node's proof before it sends its own. What is left is denial of service: the name can still be taken, the node then does not start, and its clients refuse to talk to whatever holds the name.
- 0.1.0 could be ended by one line, with no token, from any local process that could write to the control connection, for example the JSON value `null`. With default permissions only the node's own user and administrators can write to it. The new handshake alone did not close that: a proof that was not a string, such as an object that cannot be turned into text, still ended the node. 0.1.1 as a whole does. A proof counts only when it is a string, on both sides. Nothing a client sends, before or after the handshake, ends the node: such a line, or an error while the node reads it, ends only that connection.

### Added

- `raven forget <peer>` unpairs a peer. Only a person can run it: it is not available to agents over MCP.
  - The peer's link and pending connection attempts are closed, and its codes are refused.
  - Its changes are hidden from inbox, wait, checkpoint, status, delivery and why.
  - Nothing is deleted. Pairing with the same node again brings its records back.
  - Once a forgotten peer has sent changes, a different node with the same label cannot pair, because change IDs carry the label. That node needs another label.
- A CI workflow (`.github/workflows/ci.yml`) runs the unit and end-to-end tests on Ubuntu, Windows and macOS with Node 22 and 24.
- `internal-error` evidence. An unexpected error while handling a link is recorded with the place and a short code, never the error message, and `raven up` prints a line for it. Before, the error escaped.
- A change whose ID is already stored for another node is rejected with the reason `change-id-taken` (`frame-rejected` evidence), and no receipt is sent for it.

### Changed

- Pairing again with a node that is already paired (same keys and label) is a new connection attempt instead of an error. `raven accept` then waits for and reports the new link.

### Upgrading

- The CLI, the MCP adapter and the running node must be the same version, because the control handshake changed. Stop the node with `raven stop` before you install 0.1.1.
- If a 0.1.0 node is still running, the 0.1.1 CLI cannot reach it, so it cannot stop it either:
  - `raven status`, `raven stop` and the other commands fail with "Whatever answers on this node's control connection could not prove that it is this Raven node".
  - The MCP adapter reports that the node could not prove itself.
  - `raven up` refuses with "A Raven node is already running for this home."

  End the old node by hand (Ctrl+C in the terminal that runs `raven up`, or end its process), then start it again with 0.1.1. A 0.1.0 CLI or MCP adapter talking to a 0.1.1 node gets "The node refused the control token."
- The format between nodes did not change, so a 0.1.1 node still pairs and exchanges changes with a 0.1.0 peer. The 0.1.0 peer keeps its own behaviour: it refuses a second invite from a node it is already paired with, and it can still stall on a large sync.

## 0.1.0

First experimental version.
