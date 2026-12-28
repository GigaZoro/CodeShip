## 2026-12-28 — Chats waiting for a command or delegate free their machine seat

- A chat whose turn has ended while its background command or delegated task runs takes no machine seat, so other chats can work in the meantime. When the result arrives on a full machine, it waits and starts by itself, in arrival order and ahead of waiting messages and new work.
- When the machine is short of memory, threads and messages started by agents wait and start by themselves once memory frees. Your own messages still start at once, and so do command and delegate results.
- The capacity report and the admission journal show whether running turns, commands or delegates hold the machine's seats.
- A delegated task's result that Claude never read, because its turn ended or the server restarted, now starts another turn instead of being lost.
