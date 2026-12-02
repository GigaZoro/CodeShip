## 2026-12-02 — Codex accepts max, ultra, and catalog-advertised reasoning efforts

- Fixed Codex session startup rejecting `max` and `ultra` reasoning efforts (for example on `gpt-6.2-sol`) with `The model ... does not support "reasoningEffort=max"` or `"reasoningEffort=ultra"`.
- Pre-send Codex effort verification now validates against each model's live discovered capabilities and derives its pre-discovery fallback from the shared Codex effort list, so newly advertised reasoning tiers stay accepted while unsupported per-model values are still rejected before sending a prompt.
