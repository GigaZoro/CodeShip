## 2026-12-20 — Worktree release accepts Git merge, rebase, and rerere leftovers

- Queued worktree releases no longer stall on an empty `MERGE_RR` file left by commits with `rerere.enabled=true`, a stale `REBASE_HEAD` left by a finished rebase whose commit is on a durable ref, or a `COMMIT_EDITMSG` carrying Git's editor comment template or an earlier durable worktree commit's message. Non-empty `MERGE_RR`, active merge/rebase markers, symlinks, and unpreserved commit messages still hold release.
