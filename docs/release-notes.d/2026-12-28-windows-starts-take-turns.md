## 2026-12-28 — Processes the server starts on Windows take turns

- On Windows, a Git command or other short command that started in the same instant as the check of your Claude account could wait for up to a minute after it had finished, because the other process held its output open. The two no longer start at the same moment. Agents themselves start in another way, which a later change covers.
- A command that waits for its turn is not reported as timed out for it, and neither is the check of your Claude account. An answer that a process gave in time counts, and so does its end, even when another start held it back.
- A process start that hangs is given up after a minute with an error, and the next one begins. Stopping a command no longer waits longer than that for the start.
- Restoring a checkpoint no longer waits forever when its Git command hangs while it starts.
- Maintainers: the server's own thread now hands out the turns, in `processStartTurns.ts`, and holds the only clock for a start. A new lint rule allows worker threads only in the files listed in `vite.config.ts`, so a new one cannot start processes out of turn unnoticed. Time limits treat the processes of `SpawnWorker.ts` and `WorkerProcessSpawner.ts` alike.
