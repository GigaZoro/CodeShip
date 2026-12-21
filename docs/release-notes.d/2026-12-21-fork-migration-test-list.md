## 2026-12-21 — Landings renumber a branch's new fork migration again

- The fork migration upgrade test now takes its expected list from the migration registry instead of naming every migration. Two branches that each added a fork migration no longer both edit that test, so a landing can renumber the later one instead of stopping on a rebase conflict. A new test fails if any persistence file other than the registry names the newest fork migration by number.
