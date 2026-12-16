# One completion receipt, two database writes

[한국어](recovery.ko.md) · [Test driver](recovery.mjs) · [Recorded output](recovery-run.txt) · [Raven MCP source](https://github.com/sinsickworks/raven-mcp/tree/a0b5f08cccddce2c076855aa43c87d459a989f97)

A Windows sender gave an MCP client one job. Increment a test counter by one. A separate local worker exited at one of three points. The client ended its session without reporting an outcome. The next client received the **same task ID and text** and retried it.

All three runs of the driver produced the table below. Each row starts with a fresh database, a zero counter and its own task. Each row finished with the same Raven counters of **one send, one arrival, two reads, one reported application**. The independent database check caught a duplicate effect.

| Worker exits | Counter and stored result on reopen | Next attempt | Final counter | Raven |
| --- | --- | --- | ---: | --- |
| Before committing either write | 0, absent | Increment | 1 | PASS |
| After committing only the increment | 1, absent | Increment again | **2** | PASS |
| After committing the increment and its result together | 1, 1 | Return the stored result | 1 | PASS |

## The two records answer different questions

* The sender's delivery report tells you how many times the client reported `apply`. The first client never got that far. The receiving node returned the task to its inbox.
* The counter belongs to the application. The middle row deliberately commits the change separately from its operation record. The next attempt sees no result for its operation ID and repeats the change.
* In the last row one SQLite transaction stores the change, a stable application operation ID, the action and the original result. That ID is scoped to the example source. A display label from a transport can be reused across fresh installations.

After the last row, a separate update moved the current counter from 1 to 11. Repeating the original operation returned **1**. Reusing its ID with a different action returned a conflict. The current counter stayed at 11 through both probes.

## Reproduce the test

We used Windows, Node.js 24.22.2 with SQLite 3.53.4 and Codex CLI 0.178.0. Use a new checkout.

```sh
git clone https://github.com/sinsickworks/raven-mcp.git
cd raven-mcp
git switch --detach a0b5f08cccddce2c076855aa43c87d459a989f97
npm ci
```

Inspect [recovery.mjs](recovery.mjs), then save [the file](https://sinsickworks.github.io/raven-mcp/recovery.mjs) next to `package.json`. If needed, set `RAVEN_CODEX_BIN` to the absolute path of the native Codex executable. From the checkout, run the command below.

```sh
node recovery.mjs
```

A successful run exits with code 0 **including the intentionally broken middle case**. The script asserts all three visible outcomes and the contents of each reopened SQLite database. The disposable worker exits with code 23 at the chosen boundary. The parent checks this code. The harness closes each Codex client normally.

## Scope

Two local Raven nodes kept a WebRTC channel open on one PC. Seven Codex app-server clients (one sender and two receivers per case) used ephemeral homes, scripted MCP calls and a loopback provider. No model turn ran. The SQLite code belongs to the test application. Raven does not make external effects atomic.

This covers a worker exit while the nodes remain up. The test does not simulate power loss, concurrent writers, a Git ref transaction or a remote merge. An external service would need its own way to recover the original result or determine that it is safe to retry.

[MIT](LICENSE) · Sinsick Works
