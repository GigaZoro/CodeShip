## 2026-12-15 — Codex accepts an offered reasoning effort before its model list loads

- A Codex chat or delegate that started or resumed before T3.CodeShip had loaded the account's models refused efforts such as `persistent` that the model offers. When the cached model list cannot confirm the effort, T3.CodeShip now checks the account again and sends the turn once with the effort you chose. It refuses the effort only when the fresh list leaves it out. If Codex cannot list its models, the prompt is held back and retried instead of being refused.
