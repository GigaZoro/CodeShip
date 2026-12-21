## 2026-12-20 — The ACP terminal fallback shows only the input it sends

- A terminal fallback call whose stdin holds a JSON string instead of an object no longer shows input it never sent. `acp-mcp-call` refuses that input, so the tool call now shows without it.
