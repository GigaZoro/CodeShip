## 2026-12-21 — Worktrees return when you need them

- CodeShip can save idle worktrees locally after the last user leaves and restore them when work resumes. Reading saved diffs leaves the folder offline.
- Cleanup protects private files and unfinished work. Selected dependencies can be stored in a smaller verified offline copy.
- CodeShip retires its own local branch names once delivery, history and recovery checks pass. User branches and remote branches stay in place.
- Checkout and setup jobs account for competing disk use. A message waiting for disk space before startup can continue automatically.
- If worktree setup fails, is cancelled, or loses its result, that run stops instead of retrying automatically, and the next message runs setup again once CodeShip confirms the earlier setup process stopped.
