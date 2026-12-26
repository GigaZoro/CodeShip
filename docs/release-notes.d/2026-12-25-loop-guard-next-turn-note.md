## 2026-12-25 — Loop-guard stops tell the next turn the guard stopped it, not the user

- When CodeShip's loop guard stops a run (tool-call cap, turn cap, or thrash circuit breaker), the first turn that follows now receives a server note explaining that the loop guard stopped the previous run, not the user, naming the cap, count, and any calls that were in flight so the agent continues instead of waiting for confirmation.
- Lost background-work notices now report `Stopped by loop guard` when the loop guard ended the agent process, keeping `Chat stopped` exclusively for user Stops.
