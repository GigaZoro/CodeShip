## 2026-12-18 — A Windows folder CodeShip cannot remove names the programs using it

- When Windows refuses to remove a chat's worktree, a scratch folder or a background command's run folder because a program still works in it or has a file open there, the error now names that program and its process id, for example `in use by node.exe (pid 4120)`. Close that program, or end it in Task Manager, and try again. The server log records the same names; it never records their command lines.
- macOS and Linux are unchanged.
