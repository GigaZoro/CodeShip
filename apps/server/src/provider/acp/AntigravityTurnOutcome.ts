// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { antigravityQuotaMeter } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityTimerDeadline,
  INVOKE_SUBAGENT_STEP_TYPE,
  MAX_STEP_BYTES,
  PLANNER_TOOL_CALLS,
  protoFields,
  STEP_PLANNER_RESPONSE,
} from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// The agent's local proxy loses Google mid-reply (it waits 300s for the next bytes) and writes
// its own status line into the open stream.
const BROKEN_STREAM = /invalid stream chunk: HTTP\/1\.[01] (\d{3})\b/;
// The harness's own error line, ahead of the next protobuf field or the stack trace.
const HARNESS_ERROR_LINE = /agent executor error: ([^\u0000-\u001f\ufffd]+)/;
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const QUOTA_MODEL = /\bmetadata"?\s*:\s*(?:map\[|\{)[^\]}]*?\bmodel"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

const lastStepAfter =
  (index: number) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const hasStatus =
      database.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !==
      undefined;
    const row = database
      .prepare(
        `SELECT step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(index, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      type: row.type,
      status: typeof row.status === "number" ? row.status : null,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
    };
  };

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function verificationErrorInfo(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

/** The harness's first error line, once: it renders a wrapped error as `text: text`. */
function harnessErrorLine(text: string): string | undefined {
  const line = HARNESS_ERROR_LINE.exec(text)?.[1]?.trim();
  if (!line) return undefined;
  const half = line.slice(0, (line.length - 2) / 2);
  return line === `${half}: ${half}` ? half : line;
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
  model: string,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
    }
  | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  // A refusal holds only the quota meter it names, so work on another meter of the account does
  // not lift it. The error names the refused model; else it is the turn's. Neither known (an
  // unresolved default could run on any quota): the account.
  const refused = QUOTA_MODEL.exec(text)?.[1];
  const modelScope =
    (refused === undefined ? undefined : antigravityQuotaMeter([], refused)) ??
    (model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : antigravityQuotaMeter([], model));
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, now) ?? null,
        modelScope,
      }),
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
        verificationUrl: verification.metadata?.validation_url,
      }),
    );
  }
  const line = harnessErrorLine(text);
  const brokenStream = apiError === null ? BROKEN_STREAM.exec(line ?? "") : null;
  const httpStatus = apiError?.[1] ?? brokenStream?.[1];
  if (httpStatus === undefined) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: line ?? "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const status = apiError?.[3];
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: apiError?.[2]!.trim() ?? line!,
    // A status line in place of Google's status name leaves the HTTP status as the code.
    code: status === undefined || /^\d/.test(status) ? httpStatus : status,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, now) ?? null,
    modelScope: rateLimited ? modelScope : undefined,
  });
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

const conversationSegments = ["antigravity-acp", "conversations"];

interface SessionLog {
  readonly root: string;
  readonly segments: ReadonlyArray<string>;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  /** The last step before the prompt; the prompt's own steps come after it. */
  readonly startIndex: number;
}

/** Opens this session's own log read-only and marks where the next prompt's steps begin. */
const openSessionLog = Effect.fn("AntigravityTurnOutcome.openSessionLog")(function* (
  profileDirectory: string,
  sessionId: string,
) {
  if (!NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, identity: undefined, startIndex: -1 };
      }
      return { root, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return undefined;
  }
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return undefined;
  }
  const log: SessionLog = { root: before.root, segments, identity: before.identity, startIndex };
  return log;
});

/** Reads the prompt's steps from the same file as before it, or one it created, still unlinked. */
const readPromptSteps = Effect.fn("AntigravityTurnOutcome.readPromptSteps")(function* <A>(
  log: SessionLog,
  read: (startIndex: number) => (database: NodeSqlite.DatabaseSync) => A,
) {
  const after = yield* Effect.tryPromise({
    try: () => antigravityManagedPath(log.root, log.segments, "file"),
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  const sameFile =
    after !== undefined &&
    (log.identity === undefined ||
      (after.info.dev === log.identity.dev && after.info.ino === log.identity.ino));
  if (!sameFile) return undefined;
  return yield* readSteps(after.path, read(log.startIndex)).pipe(
    Effect.tapError(() =>
      Effect.logWarning("Could not read the Antigravity session log after the prompt."),
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  model: string,
) {
  const log = yield* openSessionLog(profileDirectory, sessionId);
  return Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean },
  ) {
    const step = log === undefined ? undefined : yield* readPromptSteps(log, lastStepAfter);
    // A retired prompt's check runs long after the error, so a relative delay has no anchor.
    const retired = options?.retired === true;
    const now = retired ? undefined : yield* DateTime.now;
    const failure = turnFailure(result.stopReason, step, now, model);
    // The reply finished but session/prompt never answered.
    const finished =
      retired &&
      failure === undefined &&
      step?.type === PLANNER_RESPONSE_STEP_TYPE &&
      step.status === DONE_STEP_STATUS;
    return finished ? ("completed" as const) : failure;
  });
});

// PlannerResponse.response and .modified_response: the model's reply text.
const PLANNER_RESPONSE_TEXT_FIELDS = [1, 8];

const replyDecoder = new TextDecoder("utf-8", { fatal: true });

/** A finished model reply that asks for no further tool calls. */
const isFinishedAnswer = (payload: Uint8Array) => {
  try {
    const planner = protoFields(payload).find(([field]) => field === STEP_PLANNER_RESPONSE)?.[1];
    if (planner === undefined) return false;
    const fields = protoFields(planner);
    return (
      !fields.some(([field]) => field === PLANNER_TOOL_CALLS) &&
      fields.some(
        ([field, value]) =>
          PLANNER_RESPONSE_TEXT_FIELDS.includes(field) &&
          replyDecoder.decode(value).trim().length > 0,
      )
    );
  } catch {
    // An undecodable step is no proof; the caller keeps treating the prompt as stalled.
    return false;
  }
};

// CORTEX_STEP_STATUS_ERROR: a failed step, which leaves no work running.
const STEP_STATUS_ERROR = 7;

// Unfinished steps read to find background work; this many counts as some.
const MAX_UNFINISHED_ROWS = 16;

const unfinishedSteps = (
  database: NodeSqlite.DatabaseSync,
  where: string,
  referenceTimeMs: number | undefined,
  ...params: ReadonlyArray<number>
) =>
  database
    .prepare(
      `SELECT idx, step_format AS format,
              CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload
       FROM steps WHERE status NOT IN (?, ?) ${where}
       ORDER BY idx DESC LIMIT ?`,
    )
    .all(MAX_STEP_BYTES, DONE_STEP_STATUS, STEP_STATUS_ERROR, ...params, MAX_UNFINISHED_ROWS)
    .map((row) => ({
      index: Number(row.idx),
      deadline:
        row.format === 0 && row.payload instanceof Uint8Array
          ? antigravityTimerDeadline(row.payload, referenceTimeMs)
          : undefined,
    }));

const endsOnFinishedAnswer =
  (now: number) => (startIndex: number) => (database: NodeSqlite.DatabaseSync) => {
    // A reply that says it is waiting looks finished too. Background commands stay unfinished
    // in the log and subagents report back into the open prompt, so either keeps it running.
    // So does the prompt's own timer, even past due: one that never fired is a stall. A timer
    // or cron an earlier, cancelled prompt left unfinished holds nothing once due from its creation.
    const unfinished = unfinishedSteps(
      database,
      "OR (idx > ? AND step_type = ?)",
      undefined,
      startIndex,
      INVOKE_SUBAGENT_STEP_TYPE,
    );
    const backgroundWork =
      unfinished.length >= MAX_UNFINISHED_ROWS ||
      unfinished.some(
        ({ index, deadline }) => index > startIndex || deadline === undefined || deadline > now,
      );
    if (backgroundWork) return false;
    const row = database
      .prepare(
        `SELECT step_type AS type, status, step_format AS format,
                CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_STEP_BYTES, startIndex);
    return (
      row?.type === PLANNER_RESPONSE_STEP_TYPE &&
      row.status === DONE_STEP_STATUS &&
      row.format === 0 &&
      row.payload instanceof Uint8Array &&
      isFinishedAnswer(row.payload)
    );
  };

const latestTimerDeadline =
  (referenceTimeMs: number | undefined) =>
  (startIndex: number) =>
  (database: NodeSqlite.DatabaseSync) => {
    const deadlines = unfinishedSteps(database, "AND idx > ?", referenceTimeMs, startIndex).flatMap(
      ({ deadline }) => (deadline === undefined ? [] : [deadline]),
    );
    return deadlines.length === 0 ? undefined : Math.max(...deadlines);
  };

/**
 * Reads a prompt's own steps: `answered` when they end on a finished reply with nothing left
 * running, which Antigravity can hold `session/prompt` open past; `pendingTimer` as the epoch ms
 * its latest unfinished native `schedule` timer or cron is due, silent on ACP until then.
 */
export const watchAntigravityPromptLog = Effect.fn("AntigravityTurnOutcome.watchPromptLog")(
  function* (
    profileDirectory: string,
    sessionId: string,
    options?: { readonly referenceTime?: () => number | undefined },
  ) {
    const log = yield* openSessionLog(profileDirectory, sessionId);
    if (log === undefined) return { answered: Effect.succeed(false), pendingTimer: undefined };
    return {
      answered: Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => readPromptSteps(log, endsOnFinishedAnswer(now))),
        Effect.map((answered) => answered === true),
      ),
      pendingTimer: Effect.suspend(() =>
        readPromptSteps(log, latestTimerDeadline(options?.referenceTime?.())),
      ),
    };
  },
);
