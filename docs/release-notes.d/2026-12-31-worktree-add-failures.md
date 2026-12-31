## 2026-12-31 — Failed worktree checkouts say what went wrong

- When a new worktree cannot be created, the error now names what Git ran into, such as "unable to create file …: Permission denied", instead of "(message withheld)". File names, paths, branches and URLs are still left out.
- Starting a chat in a new worktree now survives a one-off Git failure. If `git worktree add` fails for a reason CodeShip does not know and leaves nothing behind, CodeShip tries once more and records the first failure in the server log.
- Errors from failed Git commands now also say how much error output Git printed.
- Git errors printed right after a progress update, such as a refused sign-in during a fetch, are no longer missed.
