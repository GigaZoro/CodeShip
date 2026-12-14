## 2026-12-14 — Settling a thread whose rebased commits were changed again on the base branch

- Fixed settling refusing a worktree thread, and worktree cleanup keeping its folder, when the thread's commits had reached the base branch by a rebase or cherry-pick and a later commit there changed the same lines again. Such a commit now counts as merged when the base branch holds a copy with the same author, the same author date and the same changed lines, whitespace included, so a copy that only reformatted it still counts as unmerged.
