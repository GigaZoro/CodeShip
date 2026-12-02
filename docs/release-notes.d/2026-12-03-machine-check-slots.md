## 2026-12-03 — Machine check slots

- Capacity now reflects the landing checkout limit and accounts for checks started over SSH. Peer placement skips hosts with insufficient or unknown available memory.
- Managed machines use their declared check slots and test worker limits. On Linux and macOS, eligible checks also run at the declared lower CPU priority.
