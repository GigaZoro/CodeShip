## 2026-12-21 — Scenario drift guards and separate thread notification toasts

- Upstream sync checks and `check:changed` now catch scenario drift against T3.CodeShip's own UI labels (English and Ukrainian) and settings routes before landing, and the upstream scenarios that had drifted are updated for the fork's UI.
- In-app thread notifications from different threads or environments no longer coalesce into a single toast, so removing one environment closes only its own toasts.
