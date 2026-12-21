## 2026-12-18 — A subagent on another machine survives a restart while it starts

- When CodeShip restarted while a subagent was still starting on a linked machine, the task here failed with "Thread … was not found", and the subagent could still start there with nothing watching it. CodeShip now asks that machine for the subagent again after the restart and follows it to its result.
- A subagent cancelled while it was still starting there is now stopped once it has started, also across a restart.
