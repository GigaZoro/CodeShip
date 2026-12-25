## 2026-12-25 — An automatic update holds scheduled chats for 75 minutes at most

- Fixed scheduled chats and agents' results that waited half the night. An automatic update that found the machine busy held every start that no person made for up to four hours, until the last chat finished. It now waits up to one hour, plus 15 minutes for background work, and then installs. A chat it interrupts resumes after the restart, as before, and messages you send still start at once.
