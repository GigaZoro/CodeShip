## 2026-12-21 — check:changed says what changed in Git when it discards the test step

- When `vp run check:changed` discards its test results because Git's environment changed mid-run, it now names the change. An update that replaces git shows as `git, which changed from <old version> to <new version>`, so you know to run again. It also names a change to Git's system config, or to the `~/.config/git/ignore` or `attributes` file when something wrote one. Before, it said only "the Git environment", which left no clue to the cause.
