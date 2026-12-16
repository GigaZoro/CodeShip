import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  AutoAccountCheckOfflineError,
  isAutoAccountCheckOffline,
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
  MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
  ContextHandoffBudgetError,
  ContextHandoffBackgroundWorkError,
  promptNotSentFailure,
  providerErrorClass,
  providerFailureDiagnostic,
  providerFailureExplained,
} from "./failure.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

it("keeps catalog verdicts out of unrelated failure codes", () => {
  const failure = makeProviderFailure({
    class: "provider_error",
    code: "provider_rejected",
    catalogAdvertised: true,
  });
  assert.notProperty(failure, "catalogAdvertised");
});

it("redacts credentials and URL secrets from provider failures", () => {
  const failure = makeProviderFailure({
    message:
      'request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret sk-abcdefghijklmnop to\u001b[0mken: color-secret https://fake-user:4321\'@example.test/pkg https://fake-user:8765"@example.test/pkg for user@example.com',
    code: "provider_rejected",
    class: "provider_error",
  });

  assert.equal(failure.class, "provider_error");
  assert.equal(failure.code, "provider_rejected");
  assert.include(failure.message, "[REDACTED]");
  assert.include(failure.message, "https://example.test/path");
  assert.notInclude(failure.message, "bearer-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "url-secret");
  assert.notInclude(failure.message, "json-secret");
  assert.notInclude(failure.message, "key-secret");
  assert.notInclude(failure.message, "sk-abcdefghijklmnop");
  assert.notInclude(failure.message, "color-secret");
  assert.notInclude(failure.message, "4321");
  assert.notInclude(failure.message, "8765");
  assert.include(failure.message, "for [email]");
});

it("redacts credentials whose key names end in a credential word", () => {
  const failure = makeProviderFailure({
    code: '{"refresh_token":"code value"}',
    message:
      'oauth refresh failed: client_secret=client-value refresh_token=refresh-value {"client_secret":"json-value"} clientSecret: camel-value X-Auth-Token: header-value max_tokens=4096',
  });

  assert.equal(failure.code, '{"refresh_token":"[REDACTED]"}');
  assert.equal(
    failure.message,
    'oauth refresh failed: client_secret=[REDACTED] refresh_token=[REDACTED] {"client_secret":"[REDACTED]"} clientSecret: [REDACTED] X-Auth-Token: [REDACTED] max_tokens=4096',
  );
});

it("reports an oversized provider request as not retryable instead of the gateway's error page", () => {
  for (const message of [
    "413 <html>\n<head><title>413 Request Entity Too Large</title></head>\n<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>",
    "unexpected status 413 Payload Too Large: request body exceeds the limit",
    'API Error: 413 {"type":"error","error":{"type":"request_too_large"}}',
  ]) {
    const failure = makeProviderFailure({ message, class: "provider_error", retryable: true });

    assert.equal(failure.class, "provider_error");
    assert.equal(failure.retryable, false);
    assert.equal(
      failure.message,
      "This thread's request is too large for the provider (HTTP 413), so retrying fails the same way. Start a fresh session with /clear, or continue in a new thread.",
    );
  }
  for (const message of [
    "Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 41300.",
    "Rate limited after 413 requests.",
    "Tool result content too large to return.",
  ]) {
    const failure = makeProviderFailure({ message, retryable: true });
    assert.equal(failure.message, message);
    assert.equal(failure.retryable, true);
  }
});

it("does not split a surrogate pair at the truncation boundary", () => {
  const failure = makeProviderFailure({
    message: `${"a".repeat(MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 2)}🚀tail`,
  });

  assert.equal(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 1);
  assert.equal(failure.message.at(-1), "…");
  assert.notMatch(failure.message.slice(0, -1), /[\uD800-\uDBFF]$/u);
});

it("does not store arbitrary cause messages and preserves explicit messages", () => {
  const cause = new Error("Adapter failed", {
    cause: new Error("Session expired. Sign in again."),
  });
  for (const [value, detail] of [
    [cause, "Error > Error"],
    [Cause.fail(cause), "Error > Error"],
    ["Session expired. Sign in again.", undefined],
    [{ message: "Session expired. Sign in again." }, undefined],
    [" ", undefined],
  ] as const) {
    const failure = makeProviderFailure({ cause: value });
    assert.equal(failure.message, "Provider turn failed.");
    assert.equal(failure.detail, detail);
    const explicit = makeProviderFailure({ cause: value, message: "Provider connection closed." });
    assert.equal(explicit.message, "Provider connection closed.");
    assert.isUndefined(explicit.detail);
  }
  assert.equal(
    makeProviderFailure({ cause, detail: " \u001b[31mtoken=detail-secret " }).detail,
    "token=[REDACTED]",
  );
  assert.isUndefined(makeProviderFailure({ cause, detail: " " }).detail);
});

it("stores a cause's error tags and identifiers but none of its text", () => {
  const sentinel = "private prompt text";
  const protocolError = { code: -32603, message: `invalid input: ${sentinel}`, data: { sentinel } };
  for (const [cause, detail, diagnostic] of [
    [
      {
        _tag: "ProviderAdapterTurnStartError",
        cause: {
          _tag: "CodexAppServerRequestError",
          code: -32603,
          errorMessage: protocolError.message,
          message: protocolError.message,
          data: protocolError.data,
          method: "turn/start",
          requestId: "request-7",
          operation: "receive-response",
          cause: protocolError,
        },
      },
      "ProviderAdapterTurnStartError > CodexAppServerRequestError (method turn/start, operation receive-response, code -32603) > (code -32603)",
      `ProviderAdapterTurnStartError > CodexAppServerRequestError (method turn/start, operation receive-response, code -32603) > (code -32603): invalid input: ${sentinel}`,
    ],
    [
      {
        _tag: "ProviderAdapterTurnStartError",
        cause: {
          _tag: "CodexAppServerProcessExitedError",
          code: 1,
          stderr: sentinel,
          message: `Codex App Server process exited with code 1: ${sentinel}`,
        },
      },
      "ProviderAdapterTurnStartError > CodexAppServerProcessExitedError (exited with code 1)",
      "ProviderAdapterTurnStartError > CodexAppServerProcessExitedError (exited with code 1)",
    ],
    [
      new Error(`fetch failed: ${sentinel}`, {
        cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${sentinel}`), {
          code: "ENOTFOUND",
          hostname: sentinel,
        }),
      }),
      "Error > Error (code ENOTFOUND)",
      `Error > Error (code ENOTFOUND): getaddrinfo ENOTFOUND ${sentinel}`,
    ],
    [
      {
        _tag: "ProviderAdapterTurnStartError",
        cause: Object.assign(new Error("socket closed"), {
          name: `Error: ${sentinel}`,
          code: "ECONNRESET",
          cause: { _tag: sentinel },
        }),
      },
      "ProviderAdapterTurnStartError > (code ECONNRESET)",
      "ProviderAdapterTurnStartError > (code ECONNRESET): socket closed",
    ],
  ] as const) {
    const failure = makeProviderFailure({ cause });
    assert.equal(failure.detail, detail);
    assert.notInclude(JSON.stringify(failure), sentinel);
    assert.equal(providerFailureDiagnostic(cause), diagnostic);
  }
  assert.equal(
    providerFailureDiagnostic(new Error("request failed: Authorization: Bearer detail-secret")),
    "Error: request failed: Authorization: [REDACTED] [redacted]",
  );
});

it("preserves T3.CodeShip's own actionable errors wrapped by turn startup", () => {
  for (const error of [
    new ContextHandoffBudgetError(),
    new ContextHandoffBackgroundWorkError(),
    new ProviderSetupError({
      instanceId: ProviderInstanceId.make("claudeAgent_personal"),
      operation: "session",
      detail: "Signed in to the same account as Claude. Sign in to a different account to use it.",
    }),
    new ProviderSetupError({
      instanceId: ProviderInstanceId.make("codex"),
      operation: "runtime",
      detail: "Codex 0.144.3 does not work with this T3.CodeShip release.",
    }),
  ]) {
    const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread:handoff-error"),
      providerThreadId: ProviderThreadId.make("provider-thread:handoff-error"),
      runId: RunId.make("run:handoff-error"),
      cause: error,
    });
    assert.equal(makeProviderFailure({ cause: Cause.fail(cause) }).message, error.message);
  }
  const unanswered = {
    _tag: "CodexAppServerUnresponsiveError",
    message: "Codex app-server did not answer turn/start within 2 minutes.",
  };
  assert.equal(
    makeProviderFailure({
      cause: Cause.fail({ _tag: "ProviderAdapterEventStreamError", cause: unanswered }),
    }).message,
    unanswered.message,
  );
  const closed = {
    _tag: "CodexAppServerTransportClosedError",
    message: "The Codex App Server connection was closed.",
  };
  assert.equal(
    makeProviderFailure({
      cause: Cause.fail({ _tag: "ProviderAdapterEventStreamError", cause: closed }),
    }).message,
    closed.message,
  );
});

it("names how the provider process exited and the stage it failed in, without its output", () => {
  for (const [exit, status] of [
    [{ signal: "SIGILL" }, " after signal SIGILL"],
    [{ code: 134 }, " with code 134"],
    [{}, ""],
    [{ signal: "SIGILL Bearer signal-secret" }, ""],
  ] as const) {
    const sessionOpenFailure = {
      _tag: "ProviderSessionOpenError",
      cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("antigravity"),
        providerSessionId: ProviderSessionId.make("provider-session:private-id"),
        cause: {
          _tag: "AcpProcessExitedError",
          ...exit,
          pid: 4242,
          stderr: "*** SIGILL *** token=stderr-secret",
          cause: new Error("Process interrupted with private-detail"),
        },
      }),
    };
    const expected = `The provider session could not be opened: the provider process exited${status}. Check the server logs for the provider's output, then retry the turn.`;
    assert.equal(knownProviderFailureMessage(sessionOpenFailure), expected);
    assert.equal(makeProviderFailure({ cause: Cause.fail(sessionOpenFailure) }).message, expected);
  }
  assert.equal(
    makeProviderFailure({ cause: { _tag: "AcpProcessExitedError", code: 1 } }).message,
    "The provider process exited with code 1. Check the server logs for the provider's output, then retry the turn.",
  );
  const denied = makeProviderFailure({
    cause: {
      _tag: "CodexAppServerProcessExitedError",
      code: 1,
      stderr: "Error: Operation not permitted (os error 1) at /Users/private/Desktop",
    },
  }).message;
  assert.include(denied, "The provider process exited with code 1. It was denied access");
  assert.include(denied, "Files and Folders");
  assert.notInclude(denied, "/Users/private");
});

it("tells the user to sign in only when an ACP agent answers auth_required", () => {
  const providerSessionId = ProviderSessionId.make("provider-session:private-id");
  const sessionOpenFailure = (code: number) => ({
    _tag: "ProviderSessionOpenError",
    cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: ProviderDriverKind.make("acpRegistry"),
      providerSessionId,
      cause: Cause.fail({ _tag: "AcpRequestError", code, errorMessage: "Private agent text" }),
    }),
  });

  assert.equal(
    makeProviderFailure({ cause: Cause.fail(sessionOpenFailure(-32000)) }).message,
    "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
  );
  assert.isUndefined(knownProviderFailureMessage(sessionOpenFailure(-32603)));
});

it("keeps unrecognized reasons and provider text out of category messages", () => {
  for (const cause of [
    "Private launch command",
    { _tag: "ProviderAdapterProtocolError", detail: "Pi model 'private-config' is invalid" },
    { _tag: "ProviderAdapterProtocolError", reason: "private-config" },
    { _tag: "ProviderAdapterProtocolError", reason: "constructor" },
    { _tag: "constructor", cause: "private-config" },
    {
      _tag: "CodexAppServerRequestError",
      method: "thread/goal/set",
      message: "thread not found: private-thread",
    },
    {
      _tag: "CodexAppServerRequestError",
      method: "turn/start",
      message: "goal objective must be at most 4000 characters",
    },
    { _tag: "CommandExecutionError", command: "goal", message: "private-goal-output" },
    {
      _tag: "CommandExecutionError",
      command: "review",
      message: "A goal objective is limited to 4000 characters (got 4001).",
    },
  ]) {
    assert.equal(
      makeProviderFailure({ cause: { _tag: "ProviderAdapterTurnStartError", cause } }).message,
      "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.",
    );
  }
  assert.equal(
    makeProviderFailure({
      cause: { _tag: "ProviderAdapterProtocolError", reason: "previous_turn_active" },
    }).message,
    "Provider turn failed.",
  );
});

it("names a managed Codex policy that refuses the thread's access mode", () => {
  const message = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterTurnStartError",
      cause: {
        _tag: "CodexAppServerRequestError",
        method: "turn/start",
        code: -32600,
        message:
          "invalid thread settings override: invalid value for `sandbox_mode`: `DangerFullAccess` is not in the allowed set [ReadOnly, WorkspaceWrite] (set by /etc/codex/requirements.toml)",
      },
    },
  }).message;
  assert.notInclude(message, "Retry the turn");
  assert.match(message, /requirements|policy/iu);
});

it("uses the innermost category without carrying an outer reason into it", () => {
  assert.equal(
    makeProviderFailure({
      cause: {
        _tag: "ProviderAdapterTurnStartError",
        cause: {
          _tag: "ProviderAdapterProtocolError",
          reason: "previous_turn_active",
          cause: Cause.fail({ _tag: "ProviderAdapterOpenSessionError" }),
        },
      },
    }).message,
    "The provider session could not be opened. Check that the provider is installed and signed in, then retry the turn.",
  );
});

it("explains a native thread another client is writing to", () => {
  const inUse = new ProviderAdapter.ProviderAdapterThreadInUseError({
    driver: ProviderDriverKind.make("codex"),
    providerThreadId: ProviderThreadId.make("provider-thread:in-use"),
    detail: "This conversation is open in another Codex client.",
    cause: new Error("thread provider-thread:in-use already has an active writer"),
  });
  const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread:in-use"),
    providerThreadId: ProviderThreadId.make("provider-thread:in-use"),
    runId: RunId.make("run:in-use"),
    cause: inUse,
  });
  assert.equal(makeProviderFailure({ cause: Cause.fail(cause) }).message, inUse.message);
});

it("does not expose defect text nested inside a known error category", () => {
  const failure = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterEventStreamError",
      cause: new Error(
        `Session rejected: Bearer nested-secret https://user:pass@example.test/path?token=secret ${"x".repeat(5000)}`,
      ),
    },
  });
  assert.include(failure.message, "provider event stream closed unexpectedly");
  assert.notInclude(failure.message, "Session rejected:");
  assert.notInclude(failure.message, "nested-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.isBelow(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
});

it("gives each generic category failure and an uncertain handoff a stable code", () => {
  const codeOf = (cause: unknown, message?: string) => makeProviderFailure({ cause, message }).code;
  assert.equal(codeOf({ _tag: "ProviderAdapterTurnStartError" }), "turn_start_failed");
  assert.equal(codeOf({ _tag: "ProviderAdapterEventStreamError" }), "event_stream_closed");
  assert.equal(codeOf({ _tag: "ProviderAdapterOpenSessionError" }), "open_session_failed");
  assert.equal(codeOf({ _tag: "ProviderAdapterResumeThreadError" }), "resume_thread_failed");
  assert.equal(
    codeOf({ _tag: "ContextHandoffDeliveryUncertainError" }),
    "context_handoff_delivery_uncertain",
  );
  assert.equal(
    codeOf({ _tag: "ProviderAdapterTurnStartError", cause: { _tag: "ContextHandoffBudgetError" } }),
    null,
  );
  assert.equal(codeOf({ _tag: "ProviderAdapterTurnStartError" }, "Caller text"), null);
  assert.equal(
    makeProviderFailure({ cause: { _tag: "ProviderAdapterTurnStartError" }, code: "own" }).code,
    "own",
  );
  assert.equal(
    codeOf({ _tag: "ProviderAdapterTurnStartError", code: "ignored-nested" }),
    "ignored-nested",
  );
});

it("handles cyclic causes and throwing accessors", () => {
  const cyclic: { message: string; cause?: unknown } = {
    message: "Provider disconnected. Retry the turn.",
  };
  cyclic.cause = cyclic;
  assert.equal(makeProviderFailure({ cause: cyclic }).message, "Provider turn failed.");
  assert.equal(
    makeProviderFailure({
      cause: {
        get message() {
          throw new Error("unreadable");
        },
        get cause() {
          throw new Error("unreadable");
        },
      },
    }).message,
    "Provider turn failed.",
  );
});

it("does not serialize arbitrary provider causes", () => {
  const failure = makeProviderFailure({
    cause: {
      payload: { authorization: "Bearer nested-secret" },
      stack: "private provider stack",
    },
    class: "transport_error",
  });

  assert.deepEqual(failure, {
    class: "transport_error",
    message: "Provider turn failed.",
    code: null,
    retryable: null,
  });
});

it("keeps only trusted Google account verification URLs on provider failures", () => {
  const validUrls = [
    "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn",
    "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture",
  ];
  for (const url of validUrls) {
    assert.equal(makeProviderFailure({ verificationUrl: url }).verificationUrl, url);
  }
  for (const invalid of [
    undefined,
    "",
    "http://accounts.google.com/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?",
    "https://accounts.google.com/logout?continue=https://example.invalid",
    "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?plt=fixture#frag",
    "https://accounts.google.com/v3/signin/continue?plt=fixture\u0007",
  ]) {
    assert.isUndefined(makeProviderFailure({ verificationUrl: invalid }).verificationUrl);
  }
});

it.effect("keys terminal failure items by provider turn across retries and fallback paths", () =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const driver = ProviderDriverKind.make("codex");
    const runId = RunId.make("run:provider-failure-id");
    const base = {
      idAllocator,
      driver,
      threadId: ThreadId.make("thread:provider-failure-id"),
      runId,
      nodeId: NodeId.make("node:provider-failure-id"),
      providerThreadId: ProviderThreadId.make("provider-thread:provider-failure-id"),
      itemOrdinal: 101,
      failure: makeProviderFailure({ message: "Provider failed" }),
      occurredAt: DateTime.makeUnsafe("2026-06-22T12:00:00.000Z"),
    } as const;
    const firstTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:first");
    const secondTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:second");

    const firstAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: firstTurnId,
    });
    const retriedAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: secondTurnId,
    });
    const ingestorFallback = makeProviderFailureTurnItem({
      ...base,
      runId: null,
      nodeId: null,
      providerTurnId: firstTurnId,
    });

    assert.notEqual(firstAttempt.id, retriedAttempt.id);
    assert.equal(firstAttempt.id, ingestorFallback.id);
    assert.equal(firstAttempt.ordinal, 101);
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.each([
  ["getaddrinfo ENOTFOUND api.openai.com", "transport_error"],
  ["Cannot connect to API: connect ECONNREFUSED 10.0.0.1:443", "transport_error"],
  ["TypeError: fetch failed", "transport_error"],
  ["read ECONNRESET", "transport_error"],
  ["socket hang up", "transport_error"],
  ["error sending request for url (https://api.x.ai/v1/responses)", "transport_error"],
  ["connect ENETUNREACH 2606:4700::6810:1", "transport_error"],
  ["socket timed out", "transport_error"],
  ["Connection reset by peer", "transport_error"],
  ["i/o timeout", "transport_error"],
  ["dial tcp: lookup api.example.com: i/o timeout", "transport_error"],
  ["dial tcp: lookup api.example.com on 192.0.2.1:53: no such host", "transport_error"],
  ["dial tcp 192.0.2.1:443: connect: no route to host", "transport_error"],
  ["write udp: sendto: network is down", "transport_error"],
  ["lookup api.example.com: Temporary failure in name resolution", "transport_error"],
  ["disk I/O timeout", "provider_error"],
  ["no such hostname configured", "provider_error"],
  ["Command timed out after 120s", "provider_error"],
  [
    "tls: failed to verify certificate: x509: certificate signed by unknown authority",
    "provider_error",
  ],
  ["unable to get local issuer certificate", "provider_error"],
  ["Proxy Authentication Required", "provider_error"],
  ["The model is overloaded", "provider_error"],
  [undefined, "provider_error"],
] as const)("classifies %j as %s", (message, expected) => {
  assert.equal(providerErrorClass(message), expected);
});

it("stamps modelScope on AcpModelSelectionError and classifies AcpCatalogUnavailableError as retryable transport prompt_not_sent", () => {
  const modelRejected = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterOpenSessionError",
      cause: {
        _tag: "AcpModelSelectionError",
        model: "gemini-4-neon",
        message:
          'The agent did not accept the model "gemini-4-neon". Choose another model for this provider, then retry.',
      },
    },
  });
  assert.equal(modelRejected.class, "provider_error");
  assert.equal(modelRejected.code, "model_not_supported");
  assert.equal(modelRejected.retryable, false);
  assert.equal(modelRejected.modelScope, "gemini_4_neon");

  const catalogUnavailable = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterOpenSessionError",
      cause: {
        _tag: "AcpCatalogUnavailableError",
        model: "gemini-4-neon",
        message:
          'The provider did not return its model catalog to verify "gemini-4-neon". This is usually a transient backend or connectivity issue; retry shortly.',
      },
    },
  });
  assert.equal(catalogUnavailable.class, "transport_error");
  assert.equal(catalogUnavailable.code, "prompt_not_sent");
  assert.equal(catalogUnavailable.retryable, true);
  assert.equal(catalogUnavailable.detail, "AcpCatalogUnavailableError");
  assert.isUndefined(catalogUnavailable.modelScope);
});

it("shows T3.CodeShip's own refusal before the prompt instead of blaming the provider (AB#13506)", () => {
  const refuse = (cause: unknown) =>
    ProviderAdapter.executionProfileRefusal(
      ProviderDriverKind.make("claudeAgent"),
      {
        threadId: ThreadId.make("thread:refused"),
        providerThread: { id: ProviderThreadId.make("provider-thread:refused") },
        runId: RunId.make("run:refused"),
      },
      cause,
    );
  for (const { cause, message, detail } of [
    {
      cause: {
        _tag: "AutoQuotaFundingUnverified",
        message: "Auto could not check the provider account it chose. Retry the turn.",
      },
      message: "Auto could not check the provider account it chose. Retry the turn.",
      detail: "ProviderAdapterTurnStartError > AutoQuotaFundingUnverified",
    },
    {
      cause: "Claude did not confirm the selected model and options. Retry the turn.",
      message: "Claude did not confirm the selected model and options. Retry the turn.",
      detail: "ProviderAdapterTurnStartError > TurnStartRefusedError",
    },
    {
      cause: new ProviderAdapter.ProviderResumeUnsupportedError({
        driver: ProviderDriverKind.make("claudeAgent"),
        providerThreadId: ProviderThreadId.make("provider-thread:refused"),
      }),
      message: "This provider cannot resume without a new message. Send a message to continue.",
      detail: "ProviderAdapterTurnStartError > ProviderResumeUnsupportedError",
    },
  ]) {
    const refused = refuse(cause);
    for (const wrapped of [refused, Cause.fail(refused)]) {
      const failure = makeProviderFailure({ cause: wrapped, class: "provider_error" });
      assert.equal(failure.message, message);
      assert.equal(failure.code, "turn_start_failed");
      assert.equal(failure.detail, detail);
      assert.equal(promptNotSentFailure(undefined, wrapped).message, message);
      // Unexplained as before, so a start right after a wake still retries it.
      assert.isFalse(providerFailureExplained(wrapped));
    }
  }
  // Text that did not come through the refusal stays hidden: it can be provider output.
  assert.equal(
    makeProviderFailure({
      cause: {
        _tag: "ProviderAdapterTurnStartError",
        beforePrompt: true,
        cause: "provider said: secret",
      },
    }).message,
    "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.",
  );
});

it("classifies an offline Auto account check as retryable transport prompt_not_sent (AB#13127)", () => {
  const offline = new AutoAccountCheckOfflineError({ instanceId: "claudeAgent_school" });
  const startError = new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("claudeAgent"),
    threadId: ThreadId.make("thread:auto-offline"),
    providerThreadId: ProviderThreadId.make("provider-thread:auto-offline"),
    runId: RunId.make("run:auto-offline"),
    beforePrompt: true,
    cause: offline,
  });
  for (const cause of [startError, Cause.fail(startError)]) {
    const failure = makeProviderFailure({ cause, class: "provider_error" });
    assert.equal(failure.class, "transport_error");
    assert.equal(failure.code, "prompt_not_sent");
    assert.equal(failure.retryable, true);
    assert.equal(failure.detail, "AutoAccountCheckOfflineError");
    assert.equal(failure.message, offline.message);
    assert.isTrue(isAutoAccountCheckOffline(cause));
  }
  assert.equal(providerErrorClass(offline.message), "transport_error");
  assert.isFalse(
    isAutoAccountCheckOffline({
      _tag: "ProviderAdapterTurnStartError",
      cause: { _tag: "AutoQuotaFundingUnverified" },
    }),
  );
});
