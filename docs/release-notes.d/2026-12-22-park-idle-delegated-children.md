## 2026-12-22 — Park idle delegated children and report their parked ref

- Idle delegated child chats with unmerged commits in their own worktrees now park automatically once their local parent finishes or is idle with the delivered result (and for remote delegates once the launching environment confirmed receipt), freeing their repository slots while keeping their worktrees and branches intact.
- Parking persists the verified private Git ref and commit SHA on the thread and reports them to the parent in `task_status` and `t3_thread_read` until the child is resumed or unsettled.
- Resuming a parked child clears its parked state and reattaches to its checkout (or recreates from the verified parked commit if the checkout folder was removed).
