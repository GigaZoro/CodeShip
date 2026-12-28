## 2026-12-27 — Main no longer stays red when GitHub has no free Mac

- The job that prepares the macOS Codex package on main is restarted by itself, for up to 24 attempts, when GitHub gives it no machine. Before, main's checks stayed red until somebody restarted it, and CodeShip refused to start new work on the repository meanwhile.
