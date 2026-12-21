## 2026-12-21 — Worktree release accepts pnpm file: dependency links

- Releasing a checkout no longer stops at "unverified hard links" when a pnpm `file:` dependency hard-linked tracked package files into the checkout's own `node_modules`. This includes package files with stricter permissions, a release with `--save-ignored`, and a release requeued with or without it, whose backups keep copies of those links. A tracked file with any other hard link still holds the release, and the refusal names the step that clears it.
