## 2026-12-02 — Held POSIX process groups stay intact across command spawners

- Fixed `WorkerProcessSpawner.layerCommands` reusing the first consumer's `ChildProcessSpawner` across unrelated layers in the same Effect `MemoMap` on macOS and Linux, while keeping Windows on the shared memoized worker layer.
- Fixed the replay test harness providing raw `NodeServices.layer` without `layerHeldProcessGroups`, which memoized `ProcessRunner.layer` unheld and caused macOS `CommandRunner` process-group probes to signal freed groups.
