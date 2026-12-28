## 2026-12-21 — Worktrees return when you need them

- CodeShip can save idle worktrees locally after the last user leaves and restore them when work resumes. Reading saved diffs leaves the folder offline.
- Cleanup protects private files and unfinished work. Selected dependencies can be stored in a smaller verified offline copy.
- The four worktree rules under **Storage & cleanup** (pull request merged, inactive for some days, settled for some days, no changes) now run only when you choose **Delete now**. A machine you have not updated yet still runs them by itself.
- Deleting a chat now also frees its worktree unless it holds work or private files. Turn off **Delete worktrees with deleted threads** to keep them. If you had turned it off before, turn it off again.
- The setting for which local files cleanup keeps is gone: cleanup always keeps local work. Landing no longer reads `T3_LANDING_MIN_FREE_BYTES` and checks the space each checkout needs instead.
- **Fast worktree checkout** no longer leaves a cached checkout on disk. It clones a temporary one when several worktrees are created at once.
- CodeShip retires its own local branch names once delivery, history and recovery checks pass. User branches and remote branches stay in place.
- Checkout and setup jobs account for competing disk use. A message waiting for disk space before startup can continue automatically.
- If worktree setup fails, is cancelled, or loses its result, that run stops instead of retrying automatically, and the next message runs setup again once CodeShip confirms the earlier setup process stopped.
- Cleanup records in files, which only builds from before 9 December wrote, are no longer read. If you update from such a build, start one from 9 to 30 December first, so its saved copies stay in the list of backups.
