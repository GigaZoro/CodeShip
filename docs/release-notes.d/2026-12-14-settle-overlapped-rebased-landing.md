## 2026-12-14 — Settling a thread whose rebased commits were changed again on the base branch

- Fixed settling refusing a worktree thread, and worktree cleanup keeping its folder, when the thread's commits had reached the base branch by a rebase, cherry-pick or squash and a later commit there changed the same lines again. The thread's commits now count as merged when some commit on the base branch since the thread forked already held all of their changes, even if later commits there changed or reverted them.
- A commit the base branch holds only reformatted, or one amended after it landed, still counts as unmerged, and so does work on a file that a union or custom merge driver merges.
