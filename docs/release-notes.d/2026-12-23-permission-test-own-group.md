## 2026-12-23 — A file permission test passes in every temp folder on a Mac

- One test of copying file permissions still failed on a Mac when it was started on its own in a temp folder of a group your account is not in. The test now gives its folder to your own group, and the check's tests confirm the group itself.
