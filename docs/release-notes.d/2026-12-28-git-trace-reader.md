## 2026-12-28 — Telling whether recorded Git commands only read

- CodeShip can now judge a record of Git commands: it says "only read" when every command did, also when a variable such as `GIT_SSH_COMMAND` or `GIT_CONFIG_GLOBAL` could have made a harmless command do more.
- Nothing uses this yet. A later change records the Git commands of chats without a project and lets those that only read settle.
