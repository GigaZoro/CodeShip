## 2026-12-23 — File permission tests no longer fail on a Mac because of the temp folder

- On a Mac, the check before a landing could run its tests in a folder that belongs to a group your account is not in. The system then quietly drops one permission bit from new files, and tests that copy file permissions failed on code that was fine. The check now gives its temp folders to your own group.
