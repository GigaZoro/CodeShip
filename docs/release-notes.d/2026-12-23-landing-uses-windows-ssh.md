## 2026-12-23 — A landing from Git Bash on Windows reaches its host again

- Maintainers: a landing that runs on another machine now always starts Windows' own SSH client on Windows. From Git Bash it took the one that comes with Git, which cut the start command short, so the landing failed before its checks began.
