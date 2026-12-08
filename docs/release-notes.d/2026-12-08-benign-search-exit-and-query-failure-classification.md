## 2026-12-08 — Benign search no-match exits and search queries no longer show as failed tools

- Search commands (`rg`, `grep`, `egrep`, `fgrep`, and `git grep`, including pipelines ending in them and `cd <dir> && <search>`) that exit with code `1` and no error output are no longer classified as failed tools in turn folds, command receipts, wire projections, or the run loop guard; exit code `2+` and stderr errors still report as failures.
- Completed `file_search`, `web_search`, and approval/input request items no longer scan their search pattern or prompt text as tool failure output.
