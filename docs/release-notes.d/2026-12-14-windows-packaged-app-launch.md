## 2026-12-14 — Windows: T3.CodeShip refuses to run inside another app's AppData redirection

- On Windows, a T3.CodeShip started by a packaged app such as Claude Desktop inherited that app's redirection of AppData into its own private storage, so T3.CodeShip and its agents read and wrote that app's copy of your settings. The desktop app now says so and closes, and `t3` refuses to start in such a terminal, both asking you to start from the Start menu instead.
- T3.CodeShip no longer passes the variables of a Claude Code session that started it, such as `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT`, to its providers, terminals and tools.
