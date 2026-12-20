## 2026-12-14 — Agent tasks wait for a free repository slot

- At the repository limit, `delegate_task`, `t3_thread_launch` with a message and `create_threads` with prompts return `queued` and explain why. Work starts automatically as slots open, oldest first. You can check a delegation with `task_status` without submitting it again.
- Stopping, reordering or cancelling a message preserves the launch's worktree and memory requirements for the first automatic start. If you interrupt worktree setup, retry setup or choose a workspace before resuming.
- Your own message, **Send now** or **Resume** skips the slot and memory waits. If an update delays your choice, only your latest selection goes ahead when the pause ends. Stopping, cancelling or letting an agent edit that message clears the choice.
- Failed checks on main still block new implementation work, even when the machine is full. A request forwarded from another machine can still be declined so the sender can place it elsewhere. Launches without a message and batches with an implementation thread missing a prompt still need a free slot.
