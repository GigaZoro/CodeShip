## 2026-12-03 — Windows landing reliability

- HTML previews on Windows now reload after an edit to a stylesheet or script the page requested.
- Windows landing checks use native paths and shell fixtures, wait for the work they assert on, and retry temporary worktree removal when another process briefly holds a file lock.
