## 2026-12-10 — One guard restores missing worktrees, and never deletes leftover files

- Sending a message, starting a turn, opening a terminal, forking a thread, rolling back to a checkpoint and starting a provider session all check a thread's worktree the same way, and only one recovery runs per worktree at a time. Forking from a thread whose worktree was removed now restores it first instead of failing.
- A worktree folder that lost its Git checkout but still holds files is moved aside to a hidden `.<name>.codeship-rescue-<n>` folder next to it, never deleted. When three such folders already exist, the thread stops with a clear message instead.
- Recovery leaves worktrees a person locked alone, keeps CodeShip's own lock, restores a detached checkout at its exact commit, and stops instead of guessing when the last known commit and the pushed branch have diverged. When the restored commit differs from the last one the thread saw, the agent is told so before it continues.
- A recovery that fails is not retried automatically for the same commit; sending a new message tries once more.
