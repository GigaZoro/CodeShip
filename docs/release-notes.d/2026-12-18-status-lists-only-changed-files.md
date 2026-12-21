## 2026-12-18 — A clean worktree no longer counts unchanged binary files as changed

- A worktree whose binary files only had their file times changed, for example when a dependency install linked or unlinked them, no longer shows those files as changed. Before, `t3_worktree_status` could report changed files in a clean worktree, and Settle refused to finish the chat until some other Git command happened to clear it. Only files whose content changed are now listed and counted, in the Changes list, the commit dialog and Settle alike.
- Status checks of such a worktree are faster, since CodeShip no longer reads those binary files a second time.
