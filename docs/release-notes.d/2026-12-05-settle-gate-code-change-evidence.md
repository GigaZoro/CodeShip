## 2026-12-05 — Chats that changed no code can settle

- An agent's request to settle a chat that made no commit asks for no check or test receipt any more: scheduled runs in a scratch folder, review-only runs and runs that found nothing to do settle. A chat that made commits in its worktree since it started, or whose worktree is gone, still needs a passing check or test run through `t3_command_run`, and a refusal now lists the receipts it saw and why each did or did not count.
