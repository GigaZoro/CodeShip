## 2026-12-27 — Double-pressing Cmd+Q no longer bypasses Hold to Quit

- Fixed the desktop quit shortcut handler so a quick second press only triggers immediate quit when double-click confirmation mode is active, not in Hold to Quit mode (backported from upstream T3 Code `60c37975270`).
