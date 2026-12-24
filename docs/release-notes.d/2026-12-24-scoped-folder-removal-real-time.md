## 2026-12-24 — A test no longer hangs when its temporary folder is briefly in use

- When a test's temporary folder could not be removed at once, because a process was still writing into it or Windows still held a file, the next try waited on the test's own clock, which stands still while a test finishes. The test then hung until its time limit and could fail a landing hours in. The next try now waits in real time.
