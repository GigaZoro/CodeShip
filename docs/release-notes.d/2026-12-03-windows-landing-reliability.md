## 2026-12-03 — Windows landing reliability

- Added regression coverage for Windows HTML previews reloading when a stylesheet or script changes.
- Windows landing checks use native paths and shell fixtures, wait for the work they assert on, and retry temporary worktree removal when another process briefly holds a file lock.
