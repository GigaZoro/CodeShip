## 2026-12-23 — Edited tests run on Windows before a review

- Maintainers: `node .github/scripts/windows-tests.cjs <commit>` runs the test files a commit edits on Windows, in one GitHub job. Run it from macOS or Linux before asking for a review. A test that fails only on Windows used to show up when the change landed, after its review was over.
- Maintainers: a landing or an upstream sync started from a shell that sets `T3_WINDOWS_CHECK_PART` still checks the whole change. Before, its check could run one Windows part, and that pass counted for everything.
