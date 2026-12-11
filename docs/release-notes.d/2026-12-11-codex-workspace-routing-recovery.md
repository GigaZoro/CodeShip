## 2026-12-11 — Delegated Codex tasks recover from workspace routing outages

- Codex retries temporary workspace routing failures and can resume delegated work after a longer outage. The child's chat shows the scheduled retry time, and Stop cancels the retry. If recovery runs out, the parent gets the failure and the run ID it can use to resume the child.
