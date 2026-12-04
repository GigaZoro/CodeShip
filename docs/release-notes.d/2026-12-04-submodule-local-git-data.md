## 2026-12-04 — Cleanup keeps local submodule Git data

- Automatic worktree cleanup now keeps a checkout whose populated submodule holds local-only Git data, such as exclude rules, extra configuration or hooks, instead of force-removing it.
