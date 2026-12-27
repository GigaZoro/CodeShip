## 2026-12-27 — Double-pressing Cmd+Q no longer bypasses Hold to Quit

- Fixed the desktop quit shortcut handler to use a monotonic clock (`performance.now()`) and only trigger immediate quit on a quick second press when double-click confirmation mode is active, not in Hold to Quit mode or after a backward clock correction (backported from upstream T3 Code `d9d09384640` and `60c37975270`).
