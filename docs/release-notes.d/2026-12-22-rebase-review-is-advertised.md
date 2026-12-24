## 2026-12-22 — Agents can see whether a server admits a rebase review

- `orchestrator_capabilities` now reports `features.postCapRebaseReview`. It is true when the server admits the one rebase review after an approved third round, so an agent can check before it starts a review the server would refuse. A linked machine on an older version does not send it.
