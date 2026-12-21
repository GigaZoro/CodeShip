## 2026-12-21 — Server orchestration lifecycle tests no longer read the live repository checkout

- Fixed `runtimeLayer.test.ts`'s automatic-restart revival test so it no longer uses a nonexistent scheduled task ID or `process.cwd()` as a thread worktree, which previously depended on uncommitted or unmerged branch state and failed on clean `main` checkouts.
- Added a `GitVcsDriver.BeforeGitExecute` hook and guarded both `GitVcsDriver` and `VcsProcess` in `runtimeLayer.test.ts` so invoking Git against the live repository checkout (including during stale scheduled recovery) fails immediately instead of silently depending on host branch state.
