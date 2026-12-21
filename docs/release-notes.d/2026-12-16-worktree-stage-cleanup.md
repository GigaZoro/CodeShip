## 2026-12-16 — Windows worktree setup frees temporary disk space

- When Windows worktree setup falls back to installing dependencies in place, it removes the temporary copy even if the install fails. A retry also cleans up copies left by earlier completed runs.
