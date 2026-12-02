## 2026-12-06 — Codex checks the reasoning effort against what the model offers

- Before sending a Codex turn, the requested reasoning effort is now checked against the efforts the chosen model advertises, so a new effort level works without an app change and one the model does not offer is still refused before the prompt is sent.
- A refused delegated launch no longer advises dropping to the `high` effort for the earlier `max` and `ultra` failure, which is fixed.
