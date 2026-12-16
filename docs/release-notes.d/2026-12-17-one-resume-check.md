## 2026-12-17 — Every automatic resume passes the same check

- Network and overload recovery, usage-limit recovery, restart continuation and another agent's resume (such as Chat Doctor's) now ask one question before a stopped run continues. A run its person stopped, a chat that is archived, deleted or settled, a run a later chat took over under the same scope key, and a run whose own worktree branch moved after it stopped are no longer resumed by any of them. The refusal and its reason are recorded on the run, and a resume still goes ahead when only `main` moved.
