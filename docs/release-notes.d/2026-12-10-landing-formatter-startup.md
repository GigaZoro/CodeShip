## 2026-12-10 — Landings repair a broken local formatter before waiting

- A landing retries the early format check after repairing an existing local install if its formatter is stale or cannot start. SSH landing worktrees leave formatting to the normal gate.
- The documentation line check respects Markdown fence indentation, and changes to testkit files under hidden directories now select the naming guard.
