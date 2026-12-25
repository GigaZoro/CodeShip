## 2026-12-25 — A chat that was still being set up when the server stopped starts again after the restart

- A chat whose folder or worktree was still being set up when the server stopped, for example for an automatic update, failed with "Worktree setup cancelled." although nobody cancelled it, and it stayed failed. A scheduled task that started just before the update lost its run that way. Such a chat now waits, and the restarted server sets it up again and starts it. A setup that you cancel yourself still ends as cancelled.
