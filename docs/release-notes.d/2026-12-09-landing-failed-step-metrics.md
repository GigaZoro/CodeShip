## 2026-12-09 — Landing records name the step that failed, and metrics show the waits and the time lost

- Every landing that does not land records which step it failed at (a check:changed step such as lint or test, the install, a timeout, the Windows check, a conflict, a lost turn, a refusal or the remote host), with a hash that matches the same failing checks across landings without naming them.
- `node scripts/landing-metrics.ts` reports p50/p90 of the slot waits, rebase, the Windows wait and the remote phases, the queueing share, and the time lost to every attempt that did not land by status and by failed step. Repeat `--file` to report the whole fleet from each machine's copied records.
