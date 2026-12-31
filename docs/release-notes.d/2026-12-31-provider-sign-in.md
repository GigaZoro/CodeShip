## 2026-12-31 — Sign in to Antigravity from the command line

- Use `t3 provider sign-in` to approve a Google account without opening CodeShip. The server verifies the expected account before replacing an existing sign-in.
- A revoked or disconnected session no longer blocks the next Antigravity sign-in. A reconnecting window keeps its pending sign-in for up to two minutes unless another client starts one.
