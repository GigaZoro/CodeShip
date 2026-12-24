## 2026-12-22 — Idle chats with work that exists on one machine stay in view

- CodeShip now parks an idle chat only when a branch of a remote already holds its latest commit, or your tracker command took the work over. Until now it also parked chats whose commits existed on that one machine, where nobody saw them again.
- Such a chat stays in your active list and keeps its repository slot. Push its branch, under any name, and the next hourly check parks it. CodeShip does not push for you.
- A delegated task and a chat whose worktree folder was removed follow the same rule. If a remote cannot be read, the chat stays open and CodeShip checks again an hour later.
