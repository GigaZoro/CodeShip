## 2026-12-05 — Checks and reviews on an old HEAD stop when a newer HEAD takes over

- When a chat starts the same check (`t3_command_run` build, test, typecheck or check:changed) or a review of the same part on a newer commit, CodeShip cancels the copy still running on the older commit and frees its check slot or reviewer. The cancelled task's result says which commit replaced it and which task runs instead. Landings and other commands are never cancelled this way.
