## 2026-12-03 — Windows temporary folder cleanup waits out busy folders

- On Windows, temporary folders used for commit messages, provider installs and similar work are now removed even when another program briefly holds them, instead of failing the operation. Cleanup gives up after seven retries if the folder stays locked.
