## 2026-12-06 — Landing no longer dies with "kill EPERM" on macOS

- A landing that stopped a finished command no longer crashes with a bare `kill EPERM` when that command left an exited, not yet reaped child in a process group of its own. macOS refuses to signal a group of only such processes, and the landing now treats that group as already gone.
