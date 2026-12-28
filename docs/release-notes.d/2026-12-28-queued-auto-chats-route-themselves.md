## 2026-12-28 — Queued Auto chats find an account by themselves

- A queued message on Auto no longer stops when its account runs out, is changed or leaves its saved mode. The server finds an account with verified room and starts the message, without a Resume from you. A chat that already runs keeps its own account while that has room.
- While no account has room, the message keeps its place and takes no slot. A chat that delegated the work is told once, and its task status says why the task waits.
- Messages an agent sent that were on hold for this reason start by themselves after the update. Ones you typed or stopped stay on hold until you resume them.
- When an Auto chat reaches its usage limit while it starts, it now shows the usage limit and recovers from it. It showed a funding error instead and stayed stopped.
- A chat on a model you named no longer moves to an account without verified plan usage when its own account reaches the limit.
