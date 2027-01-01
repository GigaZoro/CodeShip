## 2027-01-02 — Pool-metered accounts publish quota reset decisions

- `orchestrator_capabilities` with `usage: true` now publishes pool-scoped `run` and `wait` decisions in `resetDecisions` for pool-metered providers (such as Antigravity's Gemini and third-party pools) instead of returning an empty list, without fabricating banked reset claims.
- Usage meter ID normalization and account reset decisions derive from window scopes and capabilities rather than hardcoded driver-name checks.
