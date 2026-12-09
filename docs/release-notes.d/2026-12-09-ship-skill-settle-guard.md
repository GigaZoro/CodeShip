## 2026-12-09 — Ship skill no longer auto-settles human-started threads unasked

- Updated `.agents/skills/ship/SKILL.md` so finishing a shipment settles the current thread only when owned disposable worktree release is confirmed (or none remained) and either the user explicitly asked to settle/close it or the thread was started by an agent/automation (`createdBy !== "user"`).
- Human-started interactive chats now stay active after shipping so you see the final report instead of having it hidden in Settled, and threads whose worktree release failed and stayed retained are not settled prematurely.
