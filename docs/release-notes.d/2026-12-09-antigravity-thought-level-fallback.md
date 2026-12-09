## 2026-12-09 — Antigravity thought_level fallback normalization

- Saved scheduled-task and settings fallbacks that still specify Antigravity's legacy `thinking_level` option now translate to `thought_level` even when the named Antigravity account is enabled and selected directly, and the ACP adapter normalizes `thinking_level` to live `thought_level` before opening a session while keeping pre-send value validation intact.
