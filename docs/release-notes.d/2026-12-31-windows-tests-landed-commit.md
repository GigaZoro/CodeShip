## 2026-12-31 — A Windows test run no longer passes without running anything

- Maintainers: `node .github/scripts/windows-tests.cjs <commit>` now refuses a commit that is already on main. Before, it answered that the commit edits no test file and passed, although it had run nothing. For a commit on main, name the test files with `--file`, or use `node .github/scripts/windows-check.cjs <commit>` with the last commit of the push that landed it.
