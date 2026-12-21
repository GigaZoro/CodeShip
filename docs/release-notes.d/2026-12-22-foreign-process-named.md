## 2026-12-22 — A stopped command names another user's process it leaves behind

- When a background command has exited or was stopped and only a process of another user is still running in its group, the result now names that process. Before, the command was reported as cleanly stopped, and CodeShip kept waiting on that process at every retry.
