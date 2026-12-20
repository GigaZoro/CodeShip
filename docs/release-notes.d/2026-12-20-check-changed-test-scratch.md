## 2026-12-20 — `check:changed` no longer throws away test runs over the tests' own scratch files

- `check:changed` decides whether to keep the test step's results from the comparison it makes after the tests end. A difference it sees while the tests run, such as the fake binaries some tests create and then remove, only delays sharing the groups that passed until the next comparison that finds the inputs back as they were.
- When the step's results are discarded because a file's execute bits changed, the summary names that file and its bits before and after, instead of only "the checkout's file modes or untracked names".
