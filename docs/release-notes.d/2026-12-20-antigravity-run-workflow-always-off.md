## 2026-12-20 — Antigravity keeps its workflow skill out of your project on every runtime

- T3.CodeShip now turns off Antigravity's `run_workflow` tool in every session. Before, a custom `agy` build whose version T3.CodeShip could not read still wrote `skills/system/run-workflow/SKILL.md` into the project folder, where it could be committed with your work.
