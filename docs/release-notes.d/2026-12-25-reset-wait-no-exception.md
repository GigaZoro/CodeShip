## 2026-12-25 — Automatic resets always respect the wait for a plan reset

- **Redeem usage resets automatically** no longer spends a banked Claude or Codex reset when the limit's plan reset is within **Wait at most N hours for a plan reset** (48 by default). Before, it still spent one that was about to expire. That reset may now expire unused; **Use reset** still spends it by hand.
- The same wait now decides for banked 5-hour resets: with a wait shorter than 5 hours, one can be claimed when the 5-hour limit resets later than that.
