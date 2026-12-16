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

### Security

- The 0.1.0 CLI and MCP adapter sent the node's control token as their first line to whatever was listening on the node's control name. That name can be predicted from the node's home folder. Another local user who took the name before the node started received the token, and could then connect to the real node, for example as an agent, and read its inbox. In 0.1.1 the token never crosses the connection. The node and the client each prove that they know it, with HMAC-SHA256 over fresh nonces from both sides. The client checks the node's proof before it sends its own.
- In 0.1.0 any local process that could open the control connection could end the node with one line and no token, for example the JSON value `null`. In 0.1.1 nothing a client sends, before or after the handshake, ends the node; such a line ends only that connection.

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
