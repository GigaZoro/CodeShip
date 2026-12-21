## 2026-12-16 — Make the worker deadline test deterministic

- The server test now waits for the simulated Windows host to start before advancing its clock. Slow filesystem checks can no longer expire the test before the host starts.
