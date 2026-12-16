# Raven repeat runs

2026-12-16 (UTC) · win32 10.0.26300 x64 · Node v24.22.2 · node-datachannel 0.33.7 · MCP SDK 2.5.0

Scenario: scripts/demo.js: pair; session-restart bug and fix; lost receipt, resend, duplicate skipped. Each run starts two fresh node processes with their own homes, a local relay and MCP agents.

**20 of 20 runs as expected, 0 deviations.** Time per run: 8.8-40.7 s (median 9.9 s).

| run | result | seconds | links (paired, restart 1, restart 2) |
| --- | --- | --- | --- |
| 1 | as expected | 9 | 1, 2, 3 |
| 2 | as expected | 9.2 | 1, 2, 3 |
| 3 | as expected | 8.9 | 1, 2, 3 |
| 4 | as expected | 8.8 | 1, 2, 3 |
| 5 | as expected | 9.9 | 1, 2, 3 |
| 6 | as expected | 9.9 | 1, 2, 3 |
| 7 | as expected | 10.1 | 1, 2, 3 |
| 8 | as expected | 9.6 | 1, 2, 3 |
| 9 | as expected | 10.1 | 1, 2, 3 |
| 10 | as expected | 11.3 | 1, 2, 3 |
| 11 | as expected | 9.8 | 1, 2, 3 |
| 12 | as expected | 11.8 | 1, 2, 3 |
| 13 | as expected | 16.5 | 1, 2, 3 |
| 14 | as expected | 9.6 | 1, 2, 3 |
| 15 | as expected | 11.4 | 1, 2, 3 |
| 16 | as expected | 9.2 | 1, 2, 3 |
| 17 | as expected | 11.1 | 1, 2, 3 |
| 18 | as expected | 14 | 1, 2, 3 |
| 19 | as expected | 40.7 | 1, 2, 3 |
| 20 | as expected | 9.8 | 1, 2, 3 |

Expected in every run: seoul#2 fails as unread at busan's checkpoint with the cause "session 2 never read its inbox (read in session 1)", then passes after the fix; seoul#3 is pending with no arrival receipt, then passes with one arrival, one duplicate skipped and one apply.
