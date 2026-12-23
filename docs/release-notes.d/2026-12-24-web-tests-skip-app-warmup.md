## 2026-12-24 — Checks before landing reuse most web test results

- Every group of web tests compiled the whole app before it ran, which also made each release note count as something the tests had read. So every web test ran again after each landing, and a full check could run out of time without a single failure. Test runs no longer compile the app first, so most web test results are reused after a landing that only adds a release note. In two test files we measured, processor time fell by about a third.
