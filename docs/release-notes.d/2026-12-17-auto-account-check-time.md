## 2026-12-17 — Auto no longer refuses a Claude account because its check ran slowly

- When Auto picked a Claude account, the account check before the turn gave up after 8 seconds. On a busy machine that check often takes longer, so the turn failed with "The provider could not start this turn" even though the account had room. That happened to about one Auto start in seven. Every provider now gets the 60 seconds Codex already had.
