## 2026-12-06 — Memory caps for each agent and command on Linux

- On Linux, each agent session and each `t3_command_run` command now has its own memory cap, so one runaway process can no longer take the whole machine.
- An agent that goes over its cap stops with a "memory cap exceeded" error that names the cap and its peak, instead of a bare kill. A command reports the same in its result.
- The agents slice no longer throttles every agent on reclaimable cache (`MemoryHigh` is off).
