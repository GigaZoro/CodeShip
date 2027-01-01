## 2027-01-01 — A new worktree no longer stays locked when Git cannot start

- A new or restored worktree no longer stays locked when Git cannot start again right after creating it. CodeShip would later have refused to restore such a worktree if its folder went missing.
