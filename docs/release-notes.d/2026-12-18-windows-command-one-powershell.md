## 2026-12-18 — Windows background commands start one PowerShell, not two

- A background command an agent runs on Windows (`t3_command_run`) now starts directly in the PowerShell that runs it. It no longer waits for a second PowerShell and cmd to start first, so each command begins sooner and uses fewer processes. CodeShip still stops everything the command started, records its exit status and picks it up again after a restart.
- Text outside English, such as arrows, accents or Cyrillic, now stays exact in such a command. This covers what it reads from a program, what it pipes into one, and what its log shows. Windows PowerShell 5.1 used to replace or garble it.
