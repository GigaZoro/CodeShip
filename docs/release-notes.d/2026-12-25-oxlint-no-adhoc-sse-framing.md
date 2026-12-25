## 2026-12-25 — Enforce canonical SSE/MCP framing via Oxlint

- Added the `t3code/no-adhoc-sse-or-mcp-framing` Oxlint rule banning hand-rolled SSE `data:` / `text/event-stream` line splitters outside canonical `effect/encoding/Sse` decoders, with documented allowlist entries for `packages/shared/src/mcpResponsePayloads.ts`, `packages/source-control-tanstack-source/src/server/tanStackSourceEvents.ts`, and `packages/provider-pi/src/server/mcpExtensionSource.ts`.
