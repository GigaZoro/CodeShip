## 2026-12-18 — Chats in a scratch folder settle without a check

- A chat whose folder is not a Git repository and holds none of a project's checkouts, such as a No project scratch chat or a scheduled run with nothing to do, now settles without a check or test receipt, since there is no repository work to verify. A repository, a task folder that holds checkouts, and a folder that is gone or that Git cannot read still need a passing check, and so does a scratch chat whose commands ran in a checkout or committed or pushed with Git.
