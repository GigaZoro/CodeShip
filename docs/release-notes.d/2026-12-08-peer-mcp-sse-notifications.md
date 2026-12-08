## 2026-12-08 — Linked machines handle mid-call tool-list notices without false version mismatches

- Linked environment MCP calls (`tools/call` and `tools/list`) now parse SSE streams event by event and match the JSON-RPC response by request `id`, ignoring interleaved server notifications such as `notifications/tools/list_changed` instead of failing with a false version mismatch (AB#10778).
