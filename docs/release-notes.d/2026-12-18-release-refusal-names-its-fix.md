## 2026-12-18 — A refused worktree release saves nothing and says how to fix it

- `t3 thread release-worktree` now checks tracked file metadata before it saves a backup, so a refused release leaves no backup folder behind.
- The refusal names the step that clears it. For a tracked file that pnpm hard-linked into `node_modules` through a `file:` dependency, it names the linked package folder: replace each tracked file there with its own copy, then release with `--save-ignored`. Owner, permission and macOS provenance refusals name their fix too, and **Storage & cleanup** shows the same text for a kept checkout.
