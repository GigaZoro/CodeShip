## 2026-12-21 — A --save-ignored worktree release refusal names the entry and failed check

- When `t3 thread release-worktree --save-ignored` cannot safely back up an ignored file, it now says which entry stopped it (by its path inside the checkout), what was wrong with it (for example a nested repository, an extra macOS extended attribute, a directory ACL or flag, a special file, the entry limit, a file your account may not link, a full disk, or a file that changed while it was saved), and how to clear it, instead of one generic message.
- A checkout kept because a check ran out of time now says that the check timed out, not that files changed. The `Retained unpublished worktree backup` warning names the entry that kept the backup.
