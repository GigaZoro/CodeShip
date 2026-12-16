## 2026-12-16 — Usage counts a renamed transcript once

- On macOS and Windows, a transcript renamed only in letter case (`Session.jsonl` to `session.jsonl`) no longer counts twice in **Usage**, before or after a restart. Usage already double-counted this way corrects itself on the next refresh.
