## 2026-12-28 — Server tests no longer wait for the system to report a file change

- On a busy Mac the system reports a changed file late or not at all, and two server tests then ran out of time in checks of unrelated changes. Server tests now report their own file changes, and a test that still waits for the system says which folder it was watching.
