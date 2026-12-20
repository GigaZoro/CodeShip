## 2026-12-20 — A skipped scheduled run no longer strands unlanded work

- When a newer occurrence of a scheduled task overtakes a failed run, or its task or run window has ended, recovery no longer settles the chat if its worktree, or a delegate's worktree, still holds changed files or commits that are not on the default branch. The run is resumed instead (through the usual resume checks), so it can land that work and release its claim rather than leaving them for someone to rescue by hand.
