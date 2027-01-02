import { describe, expect, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  classifyPeerFailure,
  isPeerDecodeFailure,
  isPeerRelayFailure,
  mayHaveStartedPeerLaunch,
  peerFailureLogContext,
} from "./PeerFailure.ts";

type Code = OrchestratorMcpFailure["code"];

const cases = {
  capability_denied: [false, false, false, "refused"],
  parent_not_active: [false, false, true, "refused"],
  provider_unavailable: [false, false, true, "refused"],
  restricted_review_unsupported: [false, false, true, "refused"],
  model_unavailable: [false, false, true, "refused"],
  runtime_mode_escalation_denied: [false, false, true, "refused"],
  interaction_mode_escalation_denied: [false, false, true, "refused"],
  task_not_found: [false, false, true, "refused"],
  task_not_cancellable: [false, false, true, "refused"],
  thread_not_found: [false, false, false, "refused"],
  run_not_found: [false, false, false, "refused"],
  thread_not_sendable: [false, false, true, "refused"],
  thread_not_interruptible: [false, false, true, "refused"],
  invalid_request: [false, false, false, "refused"],
  worktree_commit_unavailable: [false, false, true, "refused"],
  orchestration_error: [false, false, true, "refused"],
  thread_credential_required: [false, false, true, "refused"],
  target_required: [false, false, true, "refused"],
  memory_short: [false, false, true, "refused"],
  disk_full: [false, false, true, "refused"],
  repo_capacity_full: [false, false, true, "refused"],
  passive_intent_cannot_land: [false, false, true, "refused"],
  landing_not_allowed: [false, false, true, "refused"],
  review_round_limit: [false, false, true, "refused"],
  review_unchanged: [false, false, true, "refused"],
  auto_mode_unavailable: [false, false, true, "refused"],
  automatic_way: [false, false, false, "refused"],
  no_answer: [true, false, true, "unavailable"],
  unreachable: [false, false, true, "unavailable"],
  peer_offline: [false, false, true, "unavailable"],
  peer_framing_error: [true, false, true, "unreadable"],
  peer_envelope_error: [true, false, true, "unreadable"],
  peer_schema_error: [true, false, false, "unreadable"],
  version_mismatch: [true, true, false, "version_skew"],
  option_unsupported: [false, false, true, "refused"],
} satisfies Record<
  Code,
  readonly [boolean, boolean, boolean, ReturnType<typeof classifyPeerFailure>["linkHealthClass"]]
>;

describe.each(OrchestratorMcpFailure.fields.code.literals)("peer failure policy for %s", (code) => {
  const [unknown, skew, workflowRetry, health] = cases[code];
  const failure = new OrchestratorMcpFailure({ code, message: "unsanitized peer message" });
  const policy = classifyPeerFailure(failure);

  it("allows delegated relaunches only for transient failures", () => {
    expect(policy.postDispatchOutcomeUnknown).toBe(unknown);
    expect(policy.delegatedRelaunch).toBe(health === "unavailable" ? "transient" : "never");
  });

  it("keeps a project launch on the same machine when an earlier attempt may have run", () => {
    expect(mayHaveStartedPeerLaunch(failure)).toBe(unknown || health === "unavailable");
  });

  it("tells concurrency admission whether to preserve the last capacity observation", () => {
    expect(policy.preserveLastCapacityObservation).toBe(code !== "capability_denied");
  });

  it("tells shared task checks whether the peer failure implies protocol skew", () => {
    expect(policy.impliesProtocolSkew).toBe(skew);
    expect(isPeerDecodeFailure(failure)).toBe(health === "unreadable" || health === "version_skew");
  });

  it("tells workflows whether to retry", () => {
    expect(policy.retryableInWorkflow).toBe(workflowRetry);
  });

  it.each(["FleetPause", "SharedTaskPull", "LinkedScheduledTasks", "SharedSettingsPull"])(
    "provides safe diagnostics to %s",
    () => {
      expect(peerFailureLogContext(failure)).toEqual({ code, linkHealthClass: health });
    },
  );
});

it("distinguishes a handshake failure from a lost reply using explicit execution evidence", () => {
  expect(
    classifyPeerFailure({ code: "no_answer", executed: "no" }).postDispatchOutcomeUnknown,
  ).toBe(false);
  expect(
    classifyPeerFailure({ code: "peer_offline", executed: "unknown" }).postDispatchOutcomeUnknown,
  ).toBe(true);
});

describe("isPeerRelayFailure", () => {
  const request = HttpClientRequest.post("https://peer.example/mcp");
  const makeResponse = (body: string, status: number, contentType: string) =>
    HttpClientResponse.fromWeb(
      request,
      new Response(body, { status, headers: { "content-type": contentType } }),
    );
  const sseErrorOpen = 'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"';
  const sseErrorClose = '"}}';
  const crAtBoundaryPad = "x".repeat(1024 - sseErrorOpen.length - sseErrorClose.length - 1);

  it.effect.each([
    {
      label: "plain JSON 500 JSON-RPC error",
      body: '{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"boom"}}',
      status: 500,
      contentType: "application/json",
      expected: false,
    },
    {
      label: "LF-terminated SSE 500 JSON-RPC error under 1024 bytes",
      body: 'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"boom"}}\n\n',
      status: 500,
      contentType: "text/event-stream",
      expected: false,
    },
    {
      label: "CRLF-terminated SSE 500 JSON-RPC error under 1024 bytes",
      body: 'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"boom"}}\r\n\r\n',
      status: 500,
      contentType: "text/event-stream",
      expected: false,
    },
    {
      label: "bounded-prefix SSE 500 JSON-RPC error exceeding 1024 bytes",
      body: `${sseErrorOpen}${"x".repeat(1500)}${sseErrorClose}\n\n`,
      status: 500,
      contentType: "text/event-stream",
      expected: false,
    },
    {
      label: "bounded-prefix SSE 500 JSON-RPC error cut immediately after CR at 1024 bytes",
      body: `${sseErrorOpen}${crAtBoundaryPad}${sseErrorClose}\r\n\r\n`,
      status: 500,
      contentType: "text/event-stream",
      expected: false,
    },
    {
      label: "unterminated SSE 500 body under 1024 bytes",
      body: 'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"boom"}}',
      status: 500,
      contentType: "text/event-stream",
      expected: true,
    },
    {
      label: "HTML 502 gateway error page",
      body: "<html><body>502 Bad Gateway</body></html>",
      status: 502,
      contentType: "text/html",
      expected: true,
    },
  ])("classifies $label as relay failure = $expected", ({ body, status, contentType, expected }) =>
    Effect.gen(function* () {
      expect(yield* isPeerRelayFailure(makeResponse(body, status, contentType))).toBe(expected);
    }),
  );
});
