## 2026-12-28 — Stopping an agent on Windows no longer waits for other processes

- On Windows, an agent you stop is shown as ended at most five seconds after its processes are gone, even when another process hangs while it starts. Before, that could take a minute. This also holds when the first attempt to stop it fails and a second one succeeds.
- Stopping the same agent twice at once no longer starts a second helper process that has to wait its turn.
- "Reveal in Explorer" opens the folder the quick way also when another process starts at the same moment.
- An agent that could not be started, or that you cancelled while it started, leaves nothing behind in the server.
- Not covered yet: the server still starts agents from its main thread, where a start that hangs holds up everything. AB#21879 moves them to a worker thread, and stopping them benefits from this change then.
- Maintainers: `stopWindowsJob` is the one place that stops a Windows job, and all its callers share one helper process. The worker that runs git and other commands still stops its jobs by itself: AB#23378 changes that. The process deadlines moved to `@t3tools/shared/processDeadline`. An order-dependent test of process starts that was on `main` is fixed.
