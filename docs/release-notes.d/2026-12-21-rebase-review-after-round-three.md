## 2026-12-21 — One rebase review after an approved third round

- When review round 3 approved a commit and main moved before it landed, `delegate_task` now starts one review of that commit rebased onto the new main, instead of refusing it as a fourth round. Before, the review the landing rule asks for could not start at all.
- The server checks the rebase in git first. The new base must descend from the approved one. The rebased commit must have no merge commits and must not contain the approved commit. It must change nothing beyond the approved change replayed onto the new main, apart from files that conflicted in the replay. The reviewer must be pinned to the rebased commit in this environment.
- Any other fourth review, a round 3 that did not approve, and a second rebase review are still refused, and the refusal says why. The count survives a server restart.
