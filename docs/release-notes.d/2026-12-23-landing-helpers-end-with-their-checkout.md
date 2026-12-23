## 2026-12-23 — An interrupted landing no longer leaves its checks running

- When a landing or check was cut off and its temporary checkout deleted, the helper that ends its processes could not start, because its own script was gone. The helper stayed for days, and with it whatever the check still ran. It now keeps what it needs in memory, and if ending the processes from outside fails or takes longer than 30 seconds, it ends them itself.
