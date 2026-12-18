## 2026-12-18 — Chats in a scratch folder settle without a check

- A chat whose folder is not a Git repository and holds no checkout, such as a No project scratch chat or a scheduled run with nothing to do, now settles without a check or test receipt, since there is no repository work to verify. A repository, a folder that holds a clone or worktree, and a folder that is gone or that Git cannot read still need a passing check, and so does a scratch chat whose commands ran in a checkout, committed or pushed with Git, or that edited files in a checkout elsewhere.
