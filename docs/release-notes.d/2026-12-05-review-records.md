## 2026-12-05 — Review records

- A completed `role: "review"` task run in its own worktree now leaves a record the server writes itself: the commit the reviewer's checkout was created at, its base, tree and branch, the reviewer's model, and the verdict from the last `Verdict:` line of the reviewer's final message. The new `t3_review_records` tool lists them by branch or commit, so an approval no longer lives only in chat text. A reviewer that answers `blocked` no longer uses up a review round.
