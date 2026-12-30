## 2026-12-30 — Git activity is recorded on Macs with SentinelOne

- On a Mac protected by SentinelOne, CodeShip kept no usable record of the Git commands run in a chat without a project. SentinelOne stopped one of the checks CodeShip makes before it trusts such a record. That check now runs in a way SentinelOne lets through.
- Nothing you see changes yet: whether such a chat can settle does not depend on the record so far.
- Maintainers: on macOS a cached test run replaces bash and sh with another shell, so 27 tests of the Git record judged that shell and not the Mac's own. A test file that imports the recorder (`threadGitTrace`) now runs outside the cache there, without an entry in any list.
