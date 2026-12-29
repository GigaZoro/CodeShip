## 2026-12-29 — Landings on Windows recover from a stopped check

- Maintainers: on Windows, a landing whose check was stopped, for example by an upstream sync, no longer ends with `git worktree failed: … Directory not empty` when it rebuilds its warm checkout. The lander now deletes the checkout itself, because Git for Windows follows pnpm's folder links and can empty folders outside the checkout. No change to the app.
- Maintainers: a landing that is stopped while it deletes an old checkout no longer ends with `git worktree aborted`. It waits for the upstream sync and then goes on.
