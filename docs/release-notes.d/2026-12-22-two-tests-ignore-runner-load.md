## 2026-12-22 — Two tests no longer fail because the Windows runner is busy

- The test of the blur that hides an account email now holds the blur open while it looks, instead of racing it. The check of an agent-written workflow no longer gives a run ten seconds when a test asks for it: the test's own time limit ends a run that hangs. Both had failed the full Windows suite on `main` with nothing wrong in the app.
- The workflow check now sets up its database the way the server does. It kept its own list of steps before, which had missed two and logged an error on every run. It also no longer lists every step in the test output.
