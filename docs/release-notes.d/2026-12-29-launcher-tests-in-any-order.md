## 2026-12-29 — The tests of the Linux process helper pass in any order

- These tests freeze the helper, keep its messages or hold up a folder check on purpose. One that failed or timed out could leave that to the tests after it, and in a random order dozens of them timed out. Whatever a test holds up is now let go as soon as the test is stopped, and a new test checks that.
- Tests of a hung helper no longer fail on a busy computer. They decide themselves when the helper has been silent for too long, where a limit of 2 seconds did.
- They also pass where the folder for temporary files is reached through a link, and on systems whose `env` command cannot change the folder.
