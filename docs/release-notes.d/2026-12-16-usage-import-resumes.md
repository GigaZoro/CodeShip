## 2026-12-16 — Usage no longer re-imports an older cache it already saved

- When CodeShip stopped after saving usage from an older build's cache but before removing that cache, every later start read the whole cache again and rewrote all saved usage. A start now removes it unread. A cache an older build writes later is still imported in full.
