## 2026-12-21 — Awaited Claude tasks wait out long foreground work

- A Claude chat that awaited a background task no longer fails with "Claude did not return a verifiable report for the awaited native tasks" (or "did not finish the root segment") while Claude is still busy with a long foreground command or subagent. Claude Code reports such a call only through heartbeats every 30 seconds, and CodeShip now counts them as progress for the report deadline, so a report queued behind that call, or one that runs a subagent, has time to finish.
- A running command's row now refreshes from those heartbeats too, so it no longer looks stalled while the command runs.
