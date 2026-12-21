## 2026-12-21 — Server orchestration lifecycle tests no longer read the live repository checkout

- Fixed `runtimeLayer.test.ts`'s automatic-restart revival test so it no longer uses a nonexistent scheduled task ID or `process.cwd()` as a thread worktree, which previously depended on uncommitted or unmerged branch state and failed on clean `main` checkouts.
- Guarded `runtimeLayer.test.ts`'s test `VcsProcess` layer so invoking Git against the live repository checkout fails immediately instead of silently depending on host branch state.
