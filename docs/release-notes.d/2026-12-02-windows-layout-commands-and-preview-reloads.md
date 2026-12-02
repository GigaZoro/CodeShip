## 2026-12-02 — Windows fixes for layout commands, previews, checkpoints, commits and device tools

- On Windows, a project's `t3.json` worktree layout command that quotes a path (for example one with spaces) now runs as written instead of failing.
- On Windows, editing a stylesheet or script that an open HTML preview loads now reloads that preview, as it already did on macOS and Linux.
- On Windows, restoring a checkpoint in a project that is a subfolder of its repository now completes instead of reporting that untracked files remain.
- On Windows, committing or reviewing changes from a project that is a subfolder of its repository no longer fails while files are still conflicted.
- On Windows, two cleanups of old device tool installs running at the same time no longer fail with "operation not permitted".
- Checkpoint restores now remove every file they should even when T3.CodeShip was started with Git's pathspec environment variables (such as `GIT_LITERAL_PATHSPECS`) set.
- Restored the Windows server checks that blocked landings after the latest upstream sync.
