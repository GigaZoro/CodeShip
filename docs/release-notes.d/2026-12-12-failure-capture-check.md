## 2026-12-12 — Check failure capture without filing test incidents

- Run `t3 report-failure --audit` to check five capture paths in memory and compare recent failed operations with local receipts. The audit returns counts and pass results without changing the app database.
