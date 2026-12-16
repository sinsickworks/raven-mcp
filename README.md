# Raven delivery replay

[Reproduce one completion report and two database writes](recovery.md) · [한국어](recovery.ko.md)

[Compare all three stop points](https://sinsickworks.github.io/raven-mcp/recovery.html#retry) · [한국어로 비교하기](https://sinsickworks.github.io/raven-mcp/recovery.ko.html#retry)

[Open the replay](https://sinsickworks.github.io/raven-mcp/) · [한국어](https://sinsickworks.github.io/raven-mcp/?lang=ko) · [Raven source](https://github.com/sinsickworks/raven-mcp/tree/main)

This branch serves a browser replay of one local Raven demo. The browser computes the verdict for each step. It doesn't start a node, open a network connection to another user, or call a language model.

- `trace.json` holds selected sender-side records from one run of [the demo](https://github.com/sinsickworks/raven-mcp/blob/a0b5f08cccddce2c076855aa43c87d459a989f97/scripts/demo.js) on Windows, using Node 24.22.2. The run used two node processes, scripted MCP clients, a local signaling relay and real WebRTC data channels. The labels seoul and busan are examples on one machine.
- The message bodies and node IDs are omitted. The peer is identified by its demo label. Times are relative to the first journal entry, with a 1 ms offset to preserve positive timestamps. Gaps in the event numbering reflect omitted events.
- `judge.js` and `format.js` are from [a0b5f08](https://github.com/sinsickworks/raven-mcp/tree/a0b5f08cccddce2c076855aa43c87d459a989f97/src). The UI passes an increasing prefix of the journal to the judge and displays a single delivery with the CLI formatter.
- Case 1 starts at an unread checkpoint. Choose **Start over** to step from the first send. Case 2 simulates a dropped receipt in the demo process. Only the sender's knowledge is shown.
- An apply receipt records the receiving agent’s report. The demo does not verify changes to a codebase.
- The [field note](https://sinsickworks.github.io/raven-mcp/handoff.html) ([한국어](https://sinsickworks.github.io/raven-mcp/handoff.ko.html)) lets you remove a single checkpoint and compare the verdicts. To run the small `compare.mjs` example, save it in a checkout of the main project, alongside `src/` and `test/`.
- [Codex app server](https://sinsickworks.github.io/raven-mcp/codex.html) compares an HTTP result and a reported outcome. [Windows and WSL2](https://sinsickworks.github.io/raven-mcp/wsl.html) traces a task returned to the inbox after a session ends. Both pages include runnable scripts and recorded output from one PC.

To serve this branch locally, run `python -m http.server 8000 --bind 127.0.0.1` and open http://127.0.0.1:8000/. The demo in the [main branch](https://github.com/sinsickworks/raven-mcp/tree/main#demo) runs the actual processes.

Project source is under [MIT](LICENSE). The included webfonts have their own terms for [Space Grotesk](space-LICENSE.txt), [Inter](inter-LICENSE.txt), [IBM Plex Mono](plex-LICENSE.txt) and [Sinsick Works](sinsick-font-LICENSE.txt).
