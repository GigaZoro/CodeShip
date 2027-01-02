## 2027-01-02 — Full checks no longer hang on a busy Mac's file events

- Two tests of Git's own file system monitor waited for macOS to report a file change, and failed after two minutes when its file event service was overloaded. They now start the monitor by name, and the `t3code/no-git-file-monitor-in-tests` lint rule stops a test from turning on `core.fsmonitor`.
