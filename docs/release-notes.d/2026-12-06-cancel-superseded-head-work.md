## 2026-12-06 — Checks and reviews stop once their branch is pushed past them

- When a chat's branch is pushed with a newer commit, CodeShip cancels the checks (`t3_command_run` build, test, typecheck or check:changed) and reviews still running on the older commit and frees their check slots and reviewers. This works for pushes made from a terminal or another machine (once fetched), with no new task and no window open. Only the same branch counts: landing on main or pushing another branch leaves them running.
- Starting the same check, or a review of the same part, on a newer commit also cancels the copy still running on the older one.
- Each cancelled task's result says which commit replaced it. Landings and other commands are never cancelled this way.
