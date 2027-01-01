## 2027-01-01 — Clearer Windows test diagnostics

- Windows checks warn when test groups run without recording timings. The report keeps separate counts for a failed worker start and its retry, and shows launch delays, memory lows and disk activity around slow tests.
- A retry that exits before confirming it finished now fails the check. The report no longer lists unrun files as passing on retry.
