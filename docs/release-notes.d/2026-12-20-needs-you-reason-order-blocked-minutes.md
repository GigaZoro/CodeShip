## 2026-12-20 — Needs you orders by urgency class and tracks blocked agent-minutes

- **Needs you** now orders waiting threads by urgency class first — approvals and questions (`blocked`), then failed and usage-limited runs (`failed`), then stalled runs (`stalled`), then guest requests (`review`) — with the longest wait first inside each class, shared across web, desktop, and mobile (including **Next thread that needs you** and the empty composer list).
- The UI feedback Markdown export now records daily agent-minutes blocked on you in **Needs you**, split by reason class, with a 7-day daily average and 7-day trend for the weekly UI feedback triage.
