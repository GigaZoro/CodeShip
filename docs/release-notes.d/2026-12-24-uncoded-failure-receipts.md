## 2026-12-24 — Ordinary failed tool calls no longer flood fleet failure reports

- Failure reports count a failed tool call, delegate or background command that carries no error code or message as a metric, because the chat that saw it owns it. Before, each one became a separate cause in fleet reports, which kept almost every real failure from being grouped or filed. Other failures without a code or usable message now share one cause for each kind of failure. Failures with a code keep their causes, and capture coverage still counts every receipt.
