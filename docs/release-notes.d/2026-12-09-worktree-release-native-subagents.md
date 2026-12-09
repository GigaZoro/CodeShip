## 2026-12-09 — Worktree release now supports finished provider-native subagents

- `t3 thread release-worktree` and storage cleanup now accept runless provider-native subagent threads (`thread:subagent:*`) that share a checkout once every recorded native subagent run on their parent has finished (including Antigravity native subagents that finish in `idle` with a `completed_at` timestamp).
- Running, unrecorded, or superseded native subagents continue to hold the checkout safely until complete.
