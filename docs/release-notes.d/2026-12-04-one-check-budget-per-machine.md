## 2026-12-04 — One check worker budget per machine

- `check:changed` now draws its worker slots from one budget per machine and user, so checks in two clones or repositories at once no longer run twice the safe worker count. Landing priority and crash release are unchanged. `CHECK_CHANGED_BUDGET_DIR` overrides where the budget lives.
