## 2026-12-01 — Restarting a stalled run recovers it instead of counting as a steer

- When T3.CodeShip restarts a run after a usage limit, the restart is now recorded as a recovery. Monitoring counts it as a retry and no longer reports it as "Restarted to steer" with advice to give the whole brief up front. Only a message you send while a run is going counts as a steer.
- An agent can now recover a run whose provider went silent by sending `t3_thread_send` with `mode: "restart"` and `continuationOfRunId` set to that run. The run restarts as a recovery, even when the agent works on a different task. Before, such a restart from another task waited in the queue behind the stalled run and never started. A restart that names a run that is no longer the chat's running run is refused.
