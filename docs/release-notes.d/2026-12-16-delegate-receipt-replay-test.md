## 2026-12-16 — Maintenance: the delegated-receipt replay test no longer hangs on Windows

- For people who work on T3.CodeShip: the test that checks a server resends a dropped linked-checkout confirmation sometimes hung for two minutes on the Windows landing check. It moved the test clock forward 31 minutes while a real request was still in flight, so that request's own deadline fired first. The test now waits until the confirmation reads have finished and runs each resend pass on cue, without moving the clock.
