## 2026-12-31 — A busy computer no longer turns a finished command into a timeout

- CodeShip gives every helper program it starts a time limit. In many places, a program that finished in time could still be reported as timed out when CodeShip itself was busy at that moment, for example while checking the Claude or Codex version, changing Claude plugins and MCP servers, writing titles with Claude, reading drive paths under WSL or taking a page screenshot. Those places now keep the program's answer.
- Server tests no longer fail because a loaded machine starts a program slowly.
