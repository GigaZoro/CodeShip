## 2026-12-24 — The restart test also passes on a machine that is short of memory

- The test that restarts T3.CodeShip in the middle of an agent's turn starts a real server, and that server held the test's own tasks back whenever the machine was short of memory. The test then timed out on correct code. Its server now ignores the machine's memory.
