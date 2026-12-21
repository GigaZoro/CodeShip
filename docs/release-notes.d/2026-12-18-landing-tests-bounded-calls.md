## 2026-12-18 — A hung git call costs a landing test one minute, not ten or more

- The landing tests now give each call to main a minute, and stop at origin's first failure instead of trying again for 10 minutes. One git call a test fixture hung used to hold `check:changed`, and every landing waiting on it, for more than 12 minutes. A test fails when a landing test, or a script it runs in a child process, takes the landing functions from anywhere but the test kit. Real landings keep their own limits, and so does the landing command a test starts.
