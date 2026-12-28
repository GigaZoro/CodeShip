## 2026-12-28 — Worktree cleanup tests use native macOS tools automatically

- Tests that import worktree release or storage cleanup code now run outside the macOS file tracker. Contributors can add or rename these tests without updating a separate list that could break CI on every platform.
