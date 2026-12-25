## 2026-12-25 — A landing no longer fails because another worktree fetched main

- Maintainers: `landing-turn.cjs land` could stop half an hour in with "cannot lock ref 'refs/remotes/origin/main'". Its fetch of main also updated `origin/main`, which every worktree of the clone shares, so a fetch in another worktree at the same moment made it fail. The landing now fetches main into a ref of its own alone, and moves `origin/main` on afterwards only when nobody else has.
