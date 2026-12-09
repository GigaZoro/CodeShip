## 2026-12-09 — The fork macOS release retries on the pool that last served a job

- When a hosted macOS pool gives no runner, the next attempt now goes to a pool that recently served a job before it rotates to the next one in order. Each miss costs about 15 minutes, so this cuts the waits while hosted capacity is short.
