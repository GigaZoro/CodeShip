## 2026-12-02 — Windows worktree layout commands and HTML preview reloads

- On Windows, a project's `t3.json` worktree layout command that quotes a path (for example one with spaces) now runs as written instead of failing.
- On Windows, editing a stylesheet or script that an open HTML preview loads now reloads that preview, as it already did on macOS and Linux.
- Restored the Windows server checks that blocked landings after the latest upstream sync.
