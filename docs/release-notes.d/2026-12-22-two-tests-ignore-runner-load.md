## 2026-12-22 — Two tests no longer fail because the Windows runner is busy

- The test of the blur that hides an account email now holds the blur open while it looks, instead of racing it. The check of an agent-written workflow now waits up to a minute for a run instead of ten seconds. Both had failed the full Windows suite on `main` with nothing wrong in the app.
- The workflow check now sets up its database the way the server does. It kept its own list of steps before, which had missed two and logged an error on every run.
