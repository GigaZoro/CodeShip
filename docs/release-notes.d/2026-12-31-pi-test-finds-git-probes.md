## 2026-12-31 — A Pi test gives every Git probe a real program

- Maintainers: on Windows, a test of Pi's Git records looked for a Git probe by the text of its command. A change to how probes get their script made the test wait three minutes and fail without a reason. The test's stand-in for Pi now has a path of its own and gets only that launch and its stop. Every other program really starts, also where Pi is installed on the machine, and the stand-in names any other program it is asked to run. The app itself is unchanged.
