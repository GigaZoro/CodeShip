## 2026-12-24 — A Windows folder check test no longer depends on how fast the runner is

- Two tests of the Windows dependency folder check expected at least four files to be open at the same moment, which a busy runner did not always reach, so an unrelated change could fail. A new test now holds four files until the check itself reports all four open at once, for both reading and removing a folder. A check that opens files one at a time still fails it. No change to the app.
