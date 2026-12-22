## 2026-12-15 — Locked managed worktrees

- While a chat uses a managed worktree, it now carries Git's own lock, so `git worktree remove -f` and `git worktree prune` can no longer delete the checkout under the chat. CodeShip lifts only its own lock when it removes the checkout and never touches a lock you set.
- Agents release a finished worktree in one call with the new `t3_worktree_release` tool. It refuses while another unsettled chat shares the checkout and names that chat; `t3_worktree_status` and `t3_worktree_list` list those chats too.
