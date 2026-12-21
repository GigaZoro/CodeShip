## 2026-12-21 — A --save-ignored worktree release refusal names the entry and failed check

- When `t3 thread release-worktree --save-ignored` cannot safely back up an ignored file, it now says which entry stopped it (by its path inside the checkout), what was wrong with it (for example a nested repository, an extra macOS extended attribute, a directory ACL or flag, a special file, or the entry limit), and how to clear it, instead of one generic "Could not safely inspect all ignored files" message.
