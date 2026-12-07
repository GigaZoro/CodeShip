## 2026-12-07 — Claude API credit accounts count only their own spend

- A pay-per-use Claude account's credit is now measured from the sessions that account ran. Plan usage in the same history folder no longer counts against it, so accounts stopped for credit they had not spent become available again by themselves. An account still stops at 90% of its credit, or when its own usage cannot be priced or read.
- A thread moved between a plan account and a pay-per-use account counts only for the part each one ran.
- Two pay-per-use accounts can no longer use the same API key.
