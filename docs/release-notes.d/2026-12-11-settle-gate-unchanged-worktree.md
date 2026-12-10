## 2026-12-11 — Chats that changed nothing can settle

- A chat whose worktree is clean and still holds exactly the files it started with now settles without a check or test receipt, since there is no work to verify. Scheduled runs that look around and find nothing to do no longer stay active in the sidebar.
- When the settle gate refuses a chat, it now lists the `t3_command_run` receipts it saw and says why none of them counted, so the agent knows which check to run.
