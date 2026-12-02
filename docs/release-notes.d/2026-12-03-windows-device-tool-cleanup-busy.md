## 2026-12-03 — Windows device tool cleanup waits out busy files

- On Windows, cleaning up old device tool installs now waits when another program briefly holds the cleanup lock, instead of failing.
- If the cleanup lock cannot be read until cleanup gives up, the error now says why.
