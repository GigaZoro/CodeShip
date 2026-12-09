## 2026-12-09 — Antigravity thought_level fallback normalization

- Saved scheduled-task, settings, and Auto selections that still specify Antigravity's legacy `thinking_level` option now translate consistently to `thought_level` across routing (including when the named Antigravity account is enabled), descriptor/UI selection builders, delegation, and ACP session configuration/profile confirmation before sending a prompt, while keeping pre-send value validation strict.
