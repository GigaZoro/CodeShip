## 2026-12-19 — Codex keeps the persistent reasoning effort when its model list is briefly unavailable

- A Codex chat or scheduled task that uses `persistent` reasoning, for example on `gpt-6.3-astra`, no longer fails to start with `The model ... does not support "reasoningEffort=persistent"` while Codex cannot list its models for a while. Before, a failed model-list check made CodeShip fall back to a built-in effort list that did not include `persistent`, even though the model offers it.
- The effort picker now shows this effort as "Persistent".
- Failure reports and usage reports now include the `persistent` effort instead of leaving it out.
