## 2026-12-22 — Idle child chats free up repository slots

- Once a local parent chat is settled, archived or deleted, CodeShip can park its idle delegated tasks and release their repository slots. Parking keeps their branches and worktrees. Tasks delegated from another machine stay exempt.
- An idle subagent or side chat sharing its parent's worktree no longer holds an extra slot for the same unmerged work.
