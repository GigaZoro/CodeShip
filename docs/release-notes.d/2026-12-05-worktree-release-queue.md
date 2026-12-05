## 2026-12-05 — Pending worktree releases show why they are held

- Run `t3 thread release-queue` to see pending worktree releases and their last known hold reasons. Storage Settings and `t3 doctor` show how many requests are pending or stale and how long the oldest has waited. A request is stale after 24 hours.
- If Git has already removed a checkout and its commit remains reachable from the approved refs, CodeShip preserves the release receipt for the next time the thread opens.
