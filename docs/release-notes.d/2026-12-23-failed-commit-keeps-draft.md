## 2026-12-23 — A failed commit keeps your message and excluded files

- When a commit fails, for example because a hook rejects it, the commit dialog now opens again with your message and with the files you left out still marked "Excluded", even if the thread details closed in between. Before, a retry could commit files you had excluded.
- Once a commit is made, from the dialog or with the quick button, the next commit starts empty, even if the push after it failed.
