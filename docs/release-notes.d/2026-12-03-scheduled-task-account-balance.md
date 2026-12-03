## 2026-12-03 — Scheduled tasks keep their model across accounts

- A scheduled task set to switch accounts automatically now runs the model it names on the account with the most allowance left for its reset, instead of Auto's own model.
- Accounts are ranked by remaining allowance per hour until their weekly reset.
