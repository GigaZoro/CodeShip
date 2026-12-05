## 2026-12-05 — Review records

- A completed `role: "review"` task run in its own worktree now leaves a record the server writes itself: the commit the reviewer's checkout was verified to be at, its base, tree and branch, the reviewer's model, and the verdict the reviewer submitted with `t3_submit_output`. The new `t3_review_records` tool lists them by branch or commit, so an approval no longer lives only in chat text. Only a review finished in the reviewer's first turn is recorded: one that was woken, resumed or sent another message has to be asked again.
- A review run in its own worktree in the same environment is no longer refused as `review_unchanged` or narrowed to the delta since an earlier round: it reads the whole change.
