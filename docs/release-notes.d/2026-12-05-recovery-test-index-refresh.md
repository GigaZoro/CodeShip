## 2026-12-05 — The checkout recovery test no longer fails on a busy machine

- A test of checkout recovery now waits for the recreated checkout's background index refresh before it runs Git there. Nothing changes in the app.
