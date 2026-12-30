## 2026-12-30 — Checked atomic file rewrites refuse concurrent or alias edits

- Added checked atomic file rewrite support (`readFileToRewrite`, `requireLinkTarget`, `retryWhenFileChanged`, and `FileRewriteRefusedError`) so settings and config writers can refuse dangling symlinks and concurrent or folder-replacement edits instead of overwriting newer files.
- Serialized concurrent in-process checked rewrites across symlinked/junctioned parent directories and equivalent case/Unicode filename spellings on case-insensitive volumes.
- Resolved symlinks whose target traverses another symlink and `..` so writes always land on the same target as the shell.
