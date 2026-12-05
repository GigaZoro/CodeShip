## 2026-12-05 — Review records

- Every completed `role: "review"` task now leaves a record the server writes itself: the reviewed commit, its base, tree and branch, the reviewer's model, and the verdict from the reviewer's own `Verdict:` line. The new `t3_review_records` tool lists them by branch or commit, so an approval no longer lives only in chat text.
