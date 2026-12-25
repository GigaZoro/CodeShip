/**
 * Documented allowlist for `t3code/no-adhoc-sse-or-mcp-framing`:
 * - TanStack Source's id-only cursor frames (which `effect/encoding/Sse` drops without recording)
 * - provider-pi's standalone extension template (covered by the differential conformance suite)
 * - the rule's own test fixtures
 */
export const NO_ADHOC_SSE_OR_MCP_FRAMING_ALLOWLIST = [
  "packages/source-control-tanstack-source/src/server/tanStackSourceEvents.ts",
  "packages/provider-pi/src/server/mcpExtensionSource.ts",
  "oxlint-plugin-t3code/rules/no-adhoc-sse-or-mcp-framing.test.ts",
] as const;
