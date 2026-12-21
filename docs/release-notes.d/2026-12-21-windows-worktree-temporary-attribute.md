## 2026-12-21 — Windows worktree setup accepts temporary pnpm workspace state

- Windows worktree setup and release verification now accept `FILE_ATTRIBUTE_TEMPORARY` on installed files such as `node_modules/.pnpm-workspace-state-v1.json` instead of failing the private dependency stage and falling back to a second in-place install.
- Windows worktree inspection refusals now include the entry's relative path and any refused attribute bits in setup and worktree-release messages so future unsupported attributes show up in the first failing log.
