## 2026-12-22 — Command working directories and shell-wrapped PR detection

- CodeShip now records each command tool call's working directory when the provider supplies one, holds settlement when git-write history is truncated or malformed, and detects pull request creation and branch pushes inside multi-segment, prefixed, or non-FHS POSIX shell wrappers.
