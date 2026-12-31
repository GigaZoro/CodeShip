## 2026-12-31 — A computer too busy to start Git no longer looks like a missing workspace

- When the computer ran out of processes, open files or memory, a chat could stop with "This thread's workspace folder no longer exists" or "not a usable checkout" although its folder was fine. CodeShip now says the computer is out of processes, open files or memory, and tries the message again a few minutes later. A Git command that timed out while a chat was starting is tried again the same way.
- Going back to a checkpoint that fails part-way no longer leaves the checkpoint's files staged, and it keeps what you had staged when Git stopped before changing anything.
