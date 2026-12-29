## 2026-12-29 — Checks run a test file again when nothing started it

- On a busy machine, a test worker or browser page can take longer to start than the test runner allows. `check:changed`, landings and the web render budget now run the affected files once more instead of failing, on every platform. A test that ran and failed is never repeated.
- The `check:changed` summary names each file that passed only on its second run.
