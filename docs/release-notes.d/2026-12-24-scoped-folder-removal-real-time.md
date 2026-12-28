## 2026-12-24 — A test no longer hangs when its temporary folder is briefly in use

- When a test's temporary folder could not be removed at once, because a process was still writing into it or Windows still held a file, the next try waited on the test's own clock, which stands still while a test finishes. The test then hung until its time limit and could fail a landing hours in. The next try now waits in real time.
- Two tests of the Claude CLI's leftover jobs could hang until their time limit on a busy machine: a job that was stopped before it had opened its signal pipe left the test waiting for ever. They now let the CLI go only once the job is known to run and has been seen.
- Two tests of replaced theme folders could wait on themselves for ever on a busy machine, and three more waited for the system to report a saved file. All five now report their own saves, so a slow machine cannot fail them.
