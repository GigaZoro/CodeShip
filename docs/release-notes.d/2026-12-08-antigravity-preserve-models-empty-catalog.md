## 2026-12-08 — Preserve Antigravity models during transient empty-catalog responses

- Antigravity now keeps its cached models, learned thinking levels, and Auto runtime mode under a warning status when a session opens with an empty model catalog during a transient Google backend or DNS outage, instead of clearing the model list or locking the account in a false 5-hour usage-limit hold.
- Fresh Auto chats fail over before sending when an ACP session cannot load its model catalog, pinned chats retry automatically on an extended backoff once the provider's endpoint answers again, and manual model refreshes report an error when zero models are returned.
