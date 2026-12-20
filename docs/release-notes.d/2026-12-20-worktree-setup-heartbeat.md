## 2026-12-20 — A slow worktree setup no longer times out while it is still working

- A delegate whose worktree setup ran a long quiet step, such as checking dependency files on a busy Windows machine, no longer fails after 10 minutes without output. The setup now names each long step and reports it is still working every minute, so the 10-minute limit only catches a setup that stopped making progress. The 30-minute overall limit is unchanged.
- When CodeShip stops waiting for a delegate's worktree setup, it now stops that setup too, instead of leaving it installing dependencies in the background.
- When checking a worktree's installed dependencies runs out of time, setup now says so and leaves them in place, instead of reporting that the installed files changed.
