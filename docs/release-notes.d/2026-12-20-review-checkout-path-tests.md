## 2026-12-20 — Review instructions preserve checkout paths

- Server tests on every platform now catch doubled backslashes in the checkout paths sent to
  reviewers, whether they use a shared checkout or a separate worktree.
