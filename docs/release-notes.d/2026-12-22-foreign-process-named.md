## 2026-12-22 — A stopped command names another user's process it leaves behind

- When a background command has ended or was stopped and only a process of another user is still running in its group, the result now names that process. Before, a command that ended by itself was reported without a word about it.
- CodeShip no longer waits out the full stop time again each time it checks on such a process.
