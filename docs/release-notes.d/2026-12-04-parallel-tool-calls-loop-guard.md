## 2026-12-04 — Parallel tool calls no longer trip the loop guard

- Antigravity, Codex and other ACP agents that issue several tool calls in one step no longer abort a run when those calls fail together; they count as one attempt, as they already did for Claude. Three consecutive failing steps still stop the run.
