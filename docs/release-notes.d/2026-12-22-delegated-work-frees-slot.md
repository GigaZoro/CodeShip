## 2026-12-22 — Idle child chats free up repository slots

- CodeShip can now park an idle delegated task and release its repository slot once every local chat that passed the work down is settled, archived or deleted. Parking keeps the branch and worktree. It waits while a result is still on its way to a settled chat, and tasks delegated from another machine stay exempt.
- An idle subagent or side chat in its parent's worktree no longer holds an extra slot for the same unmerged work. It keeps its slot when the parent is an open plan, review, research, design or brainstorm chat, since those hold none.
- An idle side chat is no longer parked separately from the chat whose worktree it uses.
