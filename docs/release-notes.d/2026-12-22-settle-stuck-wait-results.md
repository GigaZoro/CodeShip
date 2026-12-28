## 2026-12-22 — Finished delegated tasks no longer hold worktrees forever

- Results that a waiting `delegate_task` returned before the parent chat recorded them, and that were never marked as received, are now settled at startup. A result the parent's own reply already showed is marked as received; any other result is delivered to the parent chat, a few chats per restart. The finished chats' worktrees can then be released.
