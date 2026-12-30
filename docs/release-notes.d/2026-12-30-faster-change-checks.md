## 2026-12-30 — Maintenance: the checks before a landing repeat less work

- Maintainers: `vp run check:changed` reuses the test results of an earlier run in more cases. A different sign-in or worker count, and a first build of the resource monitor, no longer make every test run again, and the store of results now holds a complete run instead of dropping results that had just passed.
- Maintainers: a check with only two or three slots runs two or three test groups at once. It ran one at a time, and a change that selects every test did not finish within three hours.
- Maintainers: the Windows check divides the tests of the repository's own scripts over its eight parts. One part ran them all, which took about half an hour while the others were done within minutes.
- Maintainers: web scenarios run before the tests. In fail-fast mode, including during landings, a failing scenario stops the remaining tests. If a Node test batch or a Vitest group reaches its time limit, the summary names the tests, hooks and files that already failed, and a discarded run names the files whose execute permission changed.
- Maintainers: the rule about tests that start bash with bash's own flags, and the one about Git's variables in script tests, run for every change that can break them. The first had failed on `main` since a landing that never ran it.
