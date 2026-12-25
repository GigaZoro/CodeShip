## 2026-12-25 — Enforce canonical SSE/MCP framing via Oxlint

- Added the `t3code/no-adhoc-sse-or-mcp-framing` Oxlint rule banning hand-rolled SSE `data:` / `text/event-stream` response splitters outside canonical `effect/encoding/Sse` decoders, with a single-sourced allowlist covering `packages/source-control-tanstack-source/src/server/tanStackSourceEvents.ts`, `packages/provider-pi/src/server/mcpExtensionSource.ts`, and the rule's own test fixtures.
- Upgraded `oxlint-plugin-t3code/utils.ts` constant resolution to use Oxlint's scope-manager variable references and ignore merged TypeScript type-only declarations.
