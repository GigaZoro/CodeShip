## 2026-12-30 — Tests of process starts no longer hold each other up

- For maintainers: a test that ended while a process was still being started could make the next test of its file hang until its time limit. The shared test helper now waits for such a start after each test. If one never ends, the test that began it fails and says why.
