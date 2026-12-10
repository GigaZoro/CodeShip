## 2026-12-10 — Memory cap errors on systemd 255

- On Linux hosts with systemd 255 (such as Ubuntu 24.04), an agent stopped at its memory cap now shows the "memory cap exceeded" error naming the cap, instead of a plain "out of memory" kill.
- A peak at the cap alone no longer counts as a cap kill, because reading a large file fills the cap with cache too.
- The cap error no longer shows a stale peak below the cap that the agent died at.
- An agent killed by host memory pressure is no longer blamed on its cap when CodeShip could not read the memory counters cleanly at the end of an earlier turn, or when another agent's cap kill or a slice-wide out-of-memory event landed while they were read.
