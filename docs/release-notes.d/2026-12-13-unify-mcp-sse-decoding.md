## 2026-12-13 — Unified MCP SSE decoding and framing lint guard

- Unified MCP HTTP/SSE response decoding across linked environments (`PeerMcpClient`), the ACP stdio and MCP-over-ACP bridges, and provider test harnesses onto `effect/encoding/Sse` with shared total-byte caps, strict single-leading-space stripping, JSON-RPC request-ID matching, and retryable WHATWG EOF truncation handling.
- Fixed the standalone Pi MCP extension's inline SSE/JSON decoder to handle multi-line `data:` events, enforce byte caps, ignore interleaved server `ping` requests, and match replies by JSON-RPC request ID.
- Added a shared WHATWG/MCP differential conformance corpus across all consumers and the `t3code/no-adhoc-sse-or-mcp-framing` lint rule to prevent future hand-rolled SSE splitters.
