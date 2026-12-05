## 2026-12-05 — Review records

- A completed `role: "review"` task run in its own worktree now leaves a record the server writes itself: the commit the reviewer's checkout was verified to be at, its base, tree and branch, the reviewer's model, and the verdict the reviewer submitted with `t3_submit_output`. The new `t3_review_records` tool lists them by branch or commit, so an approval no longer lives only in chat text. Only a review finished in the reviewer's first turn is recorded: one that was woken, resumed or sent another message has to be asked again, which is not refused as a repeat of the unrecorded one.
- A re-review narrowed to what changed since an earlier round is no longer started if a new review part is opened while it is being prepared. Delegating it again compares afresh.
