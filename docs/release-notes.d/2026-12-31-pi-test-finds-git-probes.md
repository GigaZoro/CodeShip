## 2026-12-31 — A Pi test recognises every Git probe

- Maintainers: on Windows, a test of Pi's Git records looked for a Git probe by the text of its command. A change to how probes get their script made the test wait three minutes and fail without a reason. It now looks for the setting that every probe is started with, and the test's stand-in for Pi names any other program it is asked to run. The app itself is unchanged.
