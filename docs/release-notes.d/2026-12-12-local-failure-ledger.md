## 2026-12-12 — Keep a local record of failed attempts

- Failed turns and required operations remain visible after a retry succeeds. Ordinary nonzero command exits stay out of the incident queue.
- Use `t3 report-failure --summary` to see daily counts. The new `t3 failure-receipts` command returns a bounded page of redacted records for incident review.
