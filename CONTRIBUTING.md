# Contributing to Raven

Raven is small and experimental. Bug reports, test results from real machines and focused pull requests are all welcome.

## Set up

Requires Node.js 22 or later.

```sh
git clone https://github.com/sinsickworks/raven-mcp.git
cd raven-mcp
npm install
npm test            # unit tests, a few seconds
npm run test:e2e    # two or three node processes with real WebRTC on this machine, one to two minutes
npm run demo        # the scenario from the README
```

The tests make no network connections beyond this machine and use synthetic text only.

## Reporting a problem

- Say which version (`raven --version`), operating system and Node.js version you used, and what you ran.
- The output of `raven status` and `raven why <peer> --detail` is meant to be shared: it shows node labels, change IDs and stages, and no message text or addresses.
- Do not paste pairing codes, offer or answer codes, `changes.jsonl`, `identity.json` or `control.token`. Codes hold your machine's network addresses, and the files hold message text and secrets.
- Results from two real machines are especially useful, including failures. Say what kind of network each side was on, without addresses.

## Security reports

Private vulnerability reporting is not set up for this repository yet. Please open an issue that says only that you have a security report, with no details, and ask for a private channel.

## Pull requests

- Keep a change to one topic, and add or update a test that fails without it.
- Run `npm test` and `npm run test:e2e` before you open the pull request, and say on which system you ran them.
- An agent connection must stay unable to pair, reconnect, forget a peer, stop the node or reach the network. No MCP tool may take a URL, a path, a host, a command or a code.
- Nothing outside `changes.jsonl` and the `inbox` result may contain message text, addresses, SDP, ICE candidates, keys or codes. The privacy tests check this.

## Claims in documents

The documents say only what was run and seen.

- A result needs the command, the system and the date. If something was not run, write that it was not run.
- Keep automated tests and runs with real agent clients or real networks apart. One does not stand in for the other.
- `applied` is the receiving agent's own report. Do not describe it as proof that work was done.
- Mark planned work as planned. [ROADMAP.md](ROADMAP.md) is the place for it.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
