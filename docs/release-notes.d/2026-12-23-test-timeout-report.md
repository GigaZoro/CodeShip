## 2026-12-23 — A test that times out says what it was waiting for

- A test stopped by its time limit used to say only that it had timed out, so a run that stalled once left nothing to find the cause with. Its failure now also says how late the limit fired, whether the test's own process was idle or busy, and which programs it had started were still running, with how long each had run and how much processor time it had used.
