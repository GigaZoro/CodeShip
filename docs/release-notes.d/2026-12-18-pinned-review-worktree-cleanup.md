## 2026-12-18 — Review subagents no longer leave their worktrees behind

- A subagent started on its parent's commit, such as a reviewer, now settles once it hands its result back, and its worktree is removed after its parent settles when "Delete merged worktrees" is on. Before, a parent that amended that commit before landing it left the subagent waiting for unmerged work and its checkout on disk for good. A subagent that committed, changed files or left its branch is still kept.
