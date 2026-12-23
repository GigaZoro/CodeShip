## 2026-12-24 — Checks before landing reuse web test results again

- Every group of web tests compiled the whole app before it ran, which also made each release note and web source file count as something the tests had read. So every web test ran again after each landing, and a full check could run out of time without a single failure. Web tests now load only what they test: each group uses about a third less processor time, and results are reused when nothing they cover changed.
