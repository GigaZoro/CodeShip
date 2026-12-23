## 2026-12-23 — Pull requests and pushes are found in longer shell commands

- CodeShip now links a pull request, and refreshes linked ones after a push, when the agent runs `gh pr create` or `git push` inside a longer shell command, such as a `bash -lc "…"` wrapper, a multi-line script or a condition.
- A pull request that such a command only looks up, edits or comments on is no longer linked as if the command had created it.
