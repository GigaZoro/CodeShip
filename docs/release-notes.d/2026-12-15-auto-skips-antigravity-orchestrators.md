## 2026-12-15 — Auto no longer picks Antigravity's orchestrator models

- Auto skips Gemini Pro Orchestrator and Antigravity's other orchestrator models. Each runs several agents for every turn, so deep-tier tasks that Auto sent to one used many times a single model's quota and could stop at the tool-call limit with nothing done. Deep-tier work on Antigravity now runs on Gemini Neon. You can still pick an orchestrator model yourself.
