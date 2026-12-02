## 2026-12-02 — ProcessRunner preserves per-branch POSIX process spawner

- Stopped `WorkerProcessSpawner.layerCommands` and `ProcessRunner.layer` from memoizing an earlier branch's `ChildProcessSpawner` across POSIX Effect layer branches, keeping held process groups and the Linux process launcher active even when a sibling layer builds commands with raw `NodeServices.layer`.
