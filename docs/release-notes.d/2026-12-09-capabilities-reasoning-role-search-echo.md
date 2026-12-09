## 2026-12-09 — `orchestrator_capabilities` names each model's reasoning option and echoes its search

- Each model option in `orchestrator_capabilities` now carries `role: "reasoning"` when it sets how hard the model thinks (Antigravity's `thought_level`, Pi's `thinking`, Codex's `reasoningEffort`, and the rest), so agents no longer keep their own list of effort option ids. Agent session modes carry `role: "mode"`.
- A result built with `search` now says so at the top level, so a router can refuse a narrowed listing instead of mistaking it for every model.
- Pi's Thinking option, and ACP agents that report their reasoning level under the `thinking` category, are now treated as the effort control everywhere: a usage-limit fallback keeps their effort, role-based delegation sets it, and an effort the agent does not offer is refused before the prompt is sent.
