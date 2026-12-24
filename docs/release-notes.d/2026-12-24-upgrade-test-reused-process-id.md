## 2026-12-24 — The restart test no longer fails when Windows reuses a process number

- The test that crashes and restarts T3.CodeShip in the middle of an agent's turn told agent processes apart by their process number. Windows can give a new process the number of one that just ended, so the test sometimes missed that the agent had come back and reported a failure on correct code. Every test agent now has an identity of its own. Its wait for a restarted server and its cleanup no longer rely on the process number alone either.
