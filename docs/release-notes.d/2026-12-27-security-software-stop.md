## 2026-12-27 — T3.CodeShip says when security software stopped it

- When security software on a Mac force-stops T3.CodeShip, the next start names the program and the time in a notice and under **Settings → Maintenance → Diagnostics → Why did it die?**. Before, the app just disappeared and the start was recorded as a crash.
- Commands lost in such a stop report their result as unknown, not failed. The thread is told to check what the command did before it runs it again.
