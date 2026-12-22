## 2026-12-22 — Mobile test runs clean up after their server on Windows

- A mobile behavior or metrics run now ends every process its test server started before it removes the run's files. On Windows a helper could outlive the server and block that removal, which failed the run after its tests had passed.
