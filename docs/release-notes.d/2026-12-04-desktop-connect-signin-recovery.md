## 2026-12-04 — Saved machines reconnect when a signed-in desktop's T3 Connect sign-in loads late

- A signed-in desktop whose T3 Connect sign-in failed to load now retries it when a machine tries to connect, so saved machines come back without reloading the window.
- A stuck sign-in step no longer blocks later ones forever; it times out after 30 seconds and retries.
