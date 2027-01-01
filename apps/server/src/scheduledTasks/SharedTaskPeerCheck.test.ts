import { expect, it } from "@effect/vitest";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SCHEDULED_TASK_CLAIM_PROTOCOL } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SharedTaskPeerCheck from "./SharedTaskPeerCheck.ts";

const TASK = ScheduledTaskId.make("scheduled-task:shared");
const PEER = EnvironmentId.make("environment-peer");
const PEER_B = EnvironmentId.make("environment-peer-b");
const HERE = EnvironmentId.make("environment-here");
const SAME_VERSION = packageJson.version;
const OTHER_VERSION = "9.0.0";
const UPGRADED_VERSION = "9.1.0";
// The occurrence due at 12:00 of a half-hourly task; a run that names none counts from SINCE.
const OCCURRENCE = "2026-09-09T12:00:00.000Z";
const SINCE = "2026-09-09T11:30:00.000Z";

type PeerAnswer = (call: {
  readonly environmentId: EnvironmentId;
}) => Effect.Effect<unknown, OrchestratorMcpFailure>;

interface PeerSetup {
  readonly linked?: "reachable" | "expired" | "none";
  readonly enabled?: boolean;
  readonly peers?: ReadonlyArray<EnvironmentId>;
}

const peerCheckLayer = (
  input: PeerSetup,
  client: Partial<PeerMcpClient.PeerMcpClient["Service"]>,
) =>
  SharedTaskPeerCheck.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinks.PeerLinks)({
          enabled: Effect.succeed(input.enabled ?? true),
          get: () =>
            Effect.succeed(
              input.linked === "none"
                ? Option.none()
                : Option.some({
                    environmentId: PEER,
                    expiresAt: DateTime.makeUnsafe(
                      input.linked === "expired" ? 0 : "2100-01-01T00:00:00Z",
                    ),
                  } as never),
            ),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)(client),
      ),
    ),
  );

const MISMATCH = "Peer runs T3.CodeShip 9.0.0, newer than 1.0.0 here. Update T3.CodeShip here.";

const SCHEMA_DEFECT = "The peer returned an invalid list_scheduled_tasks result.";

/** As the real client answers: decoded with the schema the call asks for, carrying serverVersion. */
const decodedWithVersion =
  (answer: PeerAnswer, serverVersion?: (environmentId: EnvironmentId) => string | undefined) =>
  (call: { readonly environmentId: EnvironmentId; readonly success: Schema.Decoder<unknown> }) => {
    const decode = Schema.decodeUnknownEffect(call.success);
    const version = serverVersion?.(call.environmentId);
    return answer(call).pipe(
      Effect.flatMap((value) =>
        decode(value).pipe(
          Effect.mapError(
            () => new OrchestratorMcpFailure({ code: "version_mismatch", message: MISMATCH }),
          ),
        ),
      ),
      Effect.match({
        onSuccess: (value) => ({ _tag: "Success" as const, value, serverVersion: version ?? "" }),
        onFailure: (failure) => ({
          _tag: "Failure" as const,
          failure,
          serverVersion: version,
        }),
      }),
    );
  };

const check = (
  input: PeerSetup & {
    readonly answer: PeerAnswer;
    readonly occurrence?: string;
    readonly peerVersion?: string;
    readonly peerVersionMatches?: boolean;
    readonly failureCode?: OrchestratorMcpFailure["code"];
  },
) => {
  const version =
    input.peerVersion ?? (input.peerVersionMatches === true ? SAME_VERSION : undefined);
  return Effect.gen(function* () {
    const service = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
    return yield* service.check({
      taskId: TASK,
      peers: input.peers ?? [PEER],
      occurrence: input.occurrence ?? OCCURRENCE,
      since: SINCE,
    });
  }).pipe(
    Effect.provide(
      peerCheckLayer(input, {
        callWithVersion: decodedWithVersion(input.answer, () => version) as never,
        recordResultSchemaFailure: (_environmentId, tool, schemaPath) =>
          Effect.succeed({
            failure: new OrchestratorMcpFailure({
              code: input.failureCode ?? "peer_schema_error",
              message: input.failureCode === "version_mismatch" ? MISMATCH : SCHEMA_DEFECT,
              tool,
              schemaPath,
              executed: "unknown",
            }),
            peerVersionMatches: version === SAME_VERSION || input.peerVersionMatches === true,
            serverVersion: version,
          }),
      }),
    ),
  );
};

const claim = (
  input: PeerSetup & {
    readonly answer: (call: {
      readonly arguments: unknown;
    }) => Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
    readonly underPolicy?: Pick<
      Parameters<SharedTaskPeerCheck.SharedTaskPeerCheck["Service"]["claim"]>[0],
      "policyRevision" | "grant"
    >;
  },
) =>
  Effect.gen(function* () {
    const service = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
    return yield* service.claim({
      ...input.underPolicy,
      taskId: TASK,
      occurrence: SINCE,
      holder: HERE,
      replaces: null,
      peers: input.peers ?? [PEER],
    });
  }).pipe(Effect.provide(peerCheckLayer(input, { callIfAvailable: input.answer as never })));

const peerTask =
  (lastRun: unknown, fields: Record<string, unknown> = {}) =>
  () =>
    Effect.succeed({
      tasks: [{ scheduledTaskId: TASK, lastRun, ...fields }],
      claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
    });

const EARLIER_RUN = { at: "2026-09-09T10:00:00.000Z", outcome: "completed" };

// Older versions name no occurrence, so their runs, skips and checks count by when they started.
it.effect.each([
  {
    name: "working in the window",
    lastRun: { at: "2026-09-09T12:00:00.000Z", outcome: "working" },
    ranOn: PEER,
    working: true,
  },
  {
    name: "completed in the window",
    lastRun: { at: "2026-09-09T11:30:00.000Z", outcome: "completed" },
    ranOn: PEER,
    working: false,
  },
  {
    name: "completed before the window",
    lastRun: { at: "2026-09-09T11:29:59.999Z", outcome: "completed" },
    ranOn: null,
    working: false,
  },
  {
    name: "failed in the window",
    lastRun: { at: "2026-09-09T12:00:00.000Z", outcome: "failed" },
    ranOn: null,
    working: false,
  },
  {
    name: "stopped on purpose in the window",
    lastRun: { at: "2026-09-09T12:00:00.000Z", outcome: "failed", stopped: true },
    ranOn: PEER,
    working: false,
  },
  {
    name: "skipped for no work in the window",
    lastRun: EARLIER_RUN,
    fields: {
      lastSkipped: { at: SINCE, scheduledFor: SINCE, reason: "No open pull requests" },
    },
    ranOn: PEER,
    working: false,
    noWork: { reason: "No open pull requests" },
  },
  {
    name: "skipped for no work before the window",
    lastRun: EARLIER_RUN,
    fields: {
      lastSkipped: {
        at: "2026-09-09T11:29:59.999Z",
        scheduledFor: null,
        reason: "No open pull requests",
      },
    },
    ranOn: null,
    working: false,
  },
  {
    name: "checking whether there is work",
    lastRun: EARLIER_RUN,
    fields: { checkingSince: "2026-09-09T12:00:00.000Z" },
    ranOn: PEER,
    working: true,
    unstarted: true,
  },
  {
    name: "checking since before the window",
    lastRun: EARLIER_RUN,
    fields: { checkingSince: "2026-09-09T11:29:59.999Z" },
    ranOn: null,
    working: false,
  },
  {
    name: "still working, started before the window",
    lastRun: { at: "2026-09-09T11:29:59.999Z", outcome: "working" },
    ranOn: null,
    working: false,
    liveRuns: 1,
  },
  { name: "never run", lastRun: null, ranOn: null, working: false },
])(
  "a peer that names no occurrence: its last run $name",
  ({ lastRun, fields, ranOn, working, unstarted, noWork, liveRuns }) =>
    check({ answer: peerTask(lastRun, fields) }).pipe(
      Effect.map((result) => {
        expect(result.ranOn).toBe(ranOn);
        expect(result.working).toBe(working);
        // A check, or a start still on its way, holds the occurrence like a run but is none yet.
        expect(result.startedOn).toBe(unstarted === true || noWork != null ? null : ranOn);
        expect(result.noWork).toEqual(noWork ?? null);
        expect(result.liveRunsElsewhere).toEqual(
          liveRuns === undefined ? [] : [{ environmentId: PEER, liveRuns }],
        );
        expect(result.unchecked).toEqual([]);
      }),
    ),
);

// A machine that took over the 11:00 occurrence late starts its run inside 12:00's window.
const PREVIOUS = "2026-09-09T11:00:00.000Z";
const LATE = "2026-09-09T11:50:00.000Z";
const NEXT = "2026-09-09T12:30:00.000Z";
const CHECKING_NEXT = { checkingSince: NEXT, checkingFor: NEXT };

it.effect.each([
  {
    name: "a late run of the occurrence before",
    lastRun: { at: LATE, outcome: "completed", occurrence: PREVIOUS },
    ranOn: null,
    working: false,
  },
  {
    name: "a late run of the occurrence before, still going",
    lastRun: { at: LATE, outcome: "working", occurrence: PREVIOUS },
    ranOn: null,
    working: false,
    liveRuns: 1,
  },
  {
    name: "a count of two live runs while its last run has ended",
    lastRun: { at: LATE, outcome: "completed", occurrence: PREVIOUS },
    fields: { liveRuns: 2 },
    ranOn: null,
    working: false,
    liveRuns: 2,
  },
  {
    // The count also sees delegated work ending, which the last run's outcome lags behind.
    name: "a count of no live runs while its last run reads working",
    lastRun: { at: LATE, outcome: "working", occurrence: PREVIOUS },
    fields: { liveRuns: 0 },
    ranOn: null,
    working: false,
  },
  {
    name: "a live run that machine only holds, such as for its update",
    lastRun: { at: LATE, outcome: "working", occurrence: PREVIOUS },
    fields: { liveRuns: 1, heldRuns: 1 },
    ranOn: null,
    working: false,
  },
  {
    name: "a held run beside one that works",
    lastRun: { at: LATE, outcome: "working", occurrence: PREVIOUS },
    fields: { liveRuns: 2, heldRuns: 1 },
    ranOn: null,
    working: false,
    liveRuns: 1,
  },
  {
    name: "a count of more held runs than live ones",
    lastRun: { at: LATE, outcome: "working", occurrence: PREVIOUS },
    fields: { liveRuns: 1, heldRuns: 2 },
    ranOn: null,
    working: false,
  },
  {
    // Held or not, its run of this very occurrence must not start a second time.
    name: "a held run of this occurrence",
    lastRun: { at: OCCURRENCE, outcome: "working", occurrence: OCCURRENCE },
    fields: { liveRuns: 1, heldRuns: 1 },
    ranOn: PEER,
    working: true,
  },
  {
    name: "a run started now, by hand",
    lastRun: { at: LATE, outcome: "completed", occurrence: null },
    ranOn: null,
    working: false,
  },
  {
    name: "a run started by hand, still going",
    lastRun: { at: LATE, outcome: "working", occurrence: null },
    ranOn: null,
    working: false,
    liveRuns: 1,
  },
  {
    name: "a no-work skip of the occurrence before",
    lastRun: EARLIER_RUN,
    fields: {
      lastSkipped: { at: LATE, scheduledFor: PREVIOUS, reason: null, occurrence: PREVIOUS },
    },
    ranOn: null,
    working: false,
  },
  {
    name: "a check for the occurrence before",
    lastRun: EARLIER_RUN,
    fields: { checkingSince: LATE, checkingFor: PREVIOUS },
    ranOn: null,
    working: false,
  },
  {
    name: "a run of this occurrence",
    lastRun: { at: OCCURRENCE, outcome: "working", occurrence: OCCURRENCE },
    ranOn: PEER,
    working: true,
  },
  {
    // Another version shapes the fields the check does not read its own way.
    name: "a run of this occurrence, whose other fields this version would not read",
    lastRun: { at: OCCURRENCE, outcome: "working", occurrence: OCCURRENCE },
    fields: { title: 7, schedule: "hourly", projectId: null },
    ranOn: PEER,
    working: true,
  },
  {
    // A stale asker judges the occurrence it slept through; the peer is past it.
    name: "a run of a later occurrence",
    lastRun: {
      at: "2026-09-09T13:00:00.000Z",
      outcome: "completed",
      occurrence: "2026-09-09T13:00:00.000Z",
    },
    ranOn: PEER,
    working: false,
  },
  {
    name: "a no-work skip of this occurrence",
    lastRun: EARLIER_RUN,
    fields: {
      lastSkipped: {
        at: OCCURRENCE,
        scheduledFor: OCCURRENCE,
        reason: null,
        occurrence: OCCURRENCE,
      },
    },
    ranOn: PEER,
    working: false,
    noWork: { reason: null },
  },
  {
    name: "a no-work skip of this occurrence, without the time it was scheduled for",
    lastRun: EARLIER_RUN,
    fields: { lastSkipped: { at: OCCURRENCE, reason: null, occurrence: OCCURRENCE } },
    ranOn: PEER,
    working: false,
    noWork: { reason: null },
  },
  {
    name: "a check for this occurrence",
    lastRun: EARLIER_RUN,
    fields: { checkingSince: OCCURRENCE, checkingFor: OCCURRENCE },
    ranOn: PEER,
    working: true,
    unstarted: true,
  },
  {
    name: "a run of this occurrence whose chat has not started",
    lastRun: { at: OCCURRENCE, outcome: "working", occurrence: OCCURRENCE, starting: true },
    ranOn: PEER,
    working: true,
    unstarted: true,
  },
  // What already became of the occurrence wins over a check reported beside it, which may be the
  // next occurrence's.
  {
    name: "a no-work skip of this occurrence, beside a check for the next one",
    lastRun: EARLIER_RUN,
    fields: {
      lastSkipped: { at: OCCURRENCE, reason: null, occurrence: OCCURRENCE },
      ...CHECKING_NEXT,
    },
    ranOn: PEER,
    working: false,
    noWork: { reason: null },
  },
  {
    name: "a finished run of this occurrence, beside a check for the next one",
    lastRun: { at: OCCURRENCE, outcome: "completed", occurrence: OCCURRENCE },
    fields: CHECKING_NEXT,
    ranOn: PEER,
    working: false,
  },
  {
    name: "a run of this occurrence, beside a check for the next one",
    lastRun: { at: OCCURRENCE, outcome: "working", occurrence: OCCURRENCE },
    fields: CHECKING_NEXT,
    ranOn: PEER,
    working: true,
  },
  {
    name: "a failed run of this occurrence, beside a check for the next one",
    lastRun: { at: OCCURRENCE, outcome: "failed", occurrence: OCCURRENCE },
    fields: CHECKING_NEXT,
    ranOn: PEER,
    working: true,
    unstarted: true,
  },
])(
  "a peer that names occurrences: $name",
  ({ lastRun, fields, ranOn, working, unstarted, noWork, liveRuns }) =>
    check({ answer: peerTask(lastRun, fields) }).pipe(
      Effect.map((result) => {
        expect(result.ranOn).toBe(ranOn);
        expect(result.working).toBe(working);
        // A check, or a start still on its way, holds the occurrence like a run but is none yet.
        expect(result.startedOn).toBe(unstarted === true || noWork != null ? null : ranOn);
        expect(result.noWork).toEqual(noWork ?? null);
        expect(result.liveRunsElsewhere).toEqual(
          liveRuns === undefined ? [] : [{ environmentId: PEER, liveRuns }],
        );
      }),
    ),
);

// Which machine to watch decides who may take over from it, so it follows the order alone.
it.effect("the first machine in the order that has it is watched, though a later one runs it", () =>
  check({
    peers: [PEER_B, PEER],
    answer: ({ environmentId }) =>
      environmentId === PEER
        ? peerTask({ at: OCCURRENCE, outcome: "working", occurrence: OCCURRENCE })()
        : peerTask(EARLIER_RUN, { checkingSince: OCCURRENCE, checkingFor: OCCURRENCE })(),
  }).pipe(
    Effect.map((result) =>
      expect(result).toMatchObject({ ranOn: PEER_B, working: true, startedOn: PEER }),
    ),
  ),
);

// Each machine reads a fixed time's offset-free occurrence in its own zone.
it.effect.each([
  { name: "counts a run of the same local time", occurrence: "2026-09-09T09:00", ranOn: PEER },
  { name: "skips a run of the day before", occurrence: "2026-09-08T09:00", ranOn: null },
])("a fixed-time peer check $name", ({ occurrence, ranOn }) =>
  check({
    occurrence: "2026-09-09T09:00",
    answer: peerTask({ at: SINCE, outcome: "completed", occurrence }),
  }).pipe(Effect.map((result) => expect(result.ranOn).toBe(ranOn))),
);

it.effect.each([
  { name: "ran it", fields: {}, noWork: null },
  {
    name: "skipped it for no work",
    fields: { lastSkipped: { at: SINCE, scheduledFor: SINCE, reason: null } },
    noWork: { reason: null },
  },
])("a peer that $name wins over one still working", ({ fields, noWork }) =>
  check({
    peers: [EnvironmentId.make("environment-working"), PEER],
    answer: ({ environmentId }) =>
      environmentId === PEER
        ? peerTask(
            noWork === null
              ? { at: "2026-09-09T12:00:00.000Z", outcome: "completed" }
              : EARLIER_RUN,
            fields,
          )()
        : peerTask({ at: "2026-09-09T12:00:00.000Z", outcome: "working" })(),
  }).pipe(
    Effect.map((result) => {
      expect(result.ranOn).toBe(PEER);
      expect(result.working).toBe(false);
      expect(result.noWork).toEqual(noWork);
    }),
  ),
);

it.effect.each([
  {
    name: "links are off",
    input: { enabled: false, answer: peerTask(null) },
    reason: "Linked environments is turned off here.",
  },
  {
    name: "there is no link",
    input: { linked: "none" as const, answer: peerTask(null) },
    reason: "This machine is not linked.",
  },
  {
    name: "the link expired",
    input: { linked: "expired" as const, answer: peerTask(null) },
    reason: "The link has expired.",
  },
  {
    name: "the call fails",
    input: {
      answer: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "It stopped answering.",
          }),
        ),
    },
    reason: "It stopped answering.",
  },
  {
    name: "the task is not there",
    input: {
      answer: () =>
        Effect.succeed({
          tasks: [{ scheduledTaskId: "another-task", extra: 1 }],
          claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
        }),
    },
    reason: "It does not have this task yet.",
  },
  {
    name: "the task is not there on a machine before claim protocols",
    input: { answer: () => Effect.succeed({ tasks: [{ scheduledTaskId: "another-task" }] }) },
    reason: "It does not have this task yet.",
  },
  {
    name: "it lists a task this version cannot tell the id of, with no claim protocol",
    input: { answer: () => Effect.succeed({ tasks: [{ id: TASK }] }) },
    reason: SCHEMA_DEFECT,
    otherVersion: true,
  },
  {
    name: "the same version and claim protocol return an undecodable entry",
    input: {
      peerVersionMatches: true,
      answer: () =>
        Effect.succeed({
          tasks: [{ id: TASK }],
          claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
        }),
    },
    reason: SCHEMA_DEFECT,
    otherVersion: false,
  },
  {
    name: "an unknown version returns an undecodable entry with matching protocol",
    input: {
      answer: () =>
        Effect.succeed({
          tasks: [{ id: TASK }],
          claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
        }),
    },
    reason: SCHEMA_DEFECT,
    otherVersion: false,
  },
  {
    name: "another version returns an undecodable entry and names the older side",
    input: {
      peerVersion: OTHER_VERSION,
      failureCode: "version_mismatch" as const,
      answer: () =>
        Effect.succeed({
          tasks: [{ id: TASK }],
          claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
        }),
    },
    reason: MISMATCH,
    otherVersion: true,
  },
  {
    name: "the client cannot read its answer",
    input: {
      answer: () =>
        Effect.fail(new OrchestratorMcpFailure({ code: "version_mismatch", message: MISMATCH })),
    },
    reason: MISMATCH,
    otherVersion: true,
  },
  {
    name: "a same-version peer fails with a framing error",
    input: {
      peerVersion: SAME_VERSION,
      answer: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "peer_framing_error",
            executed: "unknown",
            message: "Truncated MCP response.",
          }),
        ),
    },
    reason: "Truncated MCP response.",
    otherVersion: false,
  },
  {
    name: "a same-version peer fails with an envelope error",
    input: {
      peerVersion: SAME_VERSION,
      answer: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "peer_envelope_error",
            executed: "unknown",
            message: "Missing MCP response.",
          }),
        ),
    },
    reason: "Missing MCP response.",
    otherVersion: false,
  },
  {
    name: "another version without cached protocol fails with a framing error",
    input: {
      peerVersion: OTHER_VERSION,
      answer: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "peer_framing_error",
            executed: "unknown",
            message: "Truncated MCP response.",
          }),
        ),
    },
    reason: "Truncated MCP response.",
    otherVersion: true,
  },
  {
    name: "it predates lastRun",
    input: { answer: () => Effect.succeed({ tasks: [{ scheduledTaskId: TASK }] }) },
    reason: SCHEMA_DEFECT,
    otherVersion: true,
  },
  {
    name: "its answer is not a list of tasks on the same version",
    input: {
      peerVersion: SAME_VERSION,
      answer: () => Effect.succeed({ tasks: null }),
    },
    reason: SCHEMA_DEFECT,
    otherVersion: false,
  },
  {
    name: "its answer is not a list of tasks on another version",
    input: {
      peerVersion: OTHER_VERSION,
      failureCode: "version_mismatch" as const,
      answer: () => Effect.succeed({ tasks: null }),
    },
    reason: MISMATCH,
    otherVersion: true,
  },
  {
    name: "its answer is not a list of tasks on an unknown version",
    input: { answer: () => Effect.succeed({ tasks: null }) },
    reason: SCHEMA_DEFECT,
    otherVersion: false,
  },
  {
    name: "its answer about the task does not decode on the same version",
    input: {
      peerVersion: SAME_VERSION,
      answer: peerTask({ at: OCCURRENCE, outcome: "paused" }),
    },
    reason: SCHEMA_DEFECT,
    otherVersion: false,
  },
  {
    name: "its answer about the task does not decode on another version",
    input: {
      peerVersion: OTHER_VERSION,
      failureCode: "version_mismatch" as const,
      answer: peerTask({ at: OCCURRENCE, outcome: "paused" }),
    },
    reason: MISMATCH,
    otherVersion: true,
  },
])("a peer is unchecked when $name", ({ input, reason, otherVersion }) =>
  check(input).pipe(
    Effect.map((result) => {
      expect(result.ranOn).toBeNull();
      expect(result.unchecked).toEqual([{ environmentId: PEER, reason }]);
      expect(result.otherVersion).toEqual(otherVersion === true ? [PEER] : []);
    }),
  ),
);

// Machines on different claim protocols can each decide an occurrence is theirs, so the asker
// learns of one whether or not it has the occurrence.
it.effect.each([
  { name: "the same protocol", claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL, other: false },
  { name: "a newer protocol", claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL + 1, other: true },
  { name: "no protocol, as before there was one", claimProtocol: undefined, other: true },
])("a peer that answers on $name is reported as on another version or not", (row) =>
  Effect.gen(function* () {
    const answer = (lastRun: unknown) => () =>
      Effect.succeed({
        tasks: [{ scheduledTaskId: TASK, lastRun }],
        ...(row.claimProtocol === undefined ? {} : { claimProtocol: row.claimProtocol }),
      });
    const ran = yield* check({ answer: answer({ at: OCCURRENCE, outcome: "completed" }) });
    expect(ran.ranOn).toBe(PEER);
    expect(ran.otherVersion).toEqual(row.other ? [PEER] : []);
    const idle = yield* check({ answer: answer(null) });
    expect(idle.ranOn).toBeNull();
    expect(idle.unchecked).toEqual([]);
    expect(idle.otherVersion).toEqual(row.other ? [PEER] : []);
  }),
);

it.effect.each([
  { name: "check", ask: () => check({ answer: () => Effect.never }) },
  { name: "claim", ask: () => claim({ answer: () => Effect.never }) },
])("a peer that does not answer a $name within 20 seconds is unchecked", ({ ask }) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(ask());
    yield* TestClock.adjust("20 seconds");
    const result = yield* Fiber.join(fiber);
    expect(result.unchecked).toEqual([
      { environmentId: PEER, reason: "It did not answer in time." },
    ]);
  }),
);

it.effect("a claim records the holder the peer answers with", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const result = yield* claim({
      answer: (call) => {
        asked.push(call.arguments);
        return Effect.succeedSome({ holder: PEER });
      },
    });
    expect(asked).toEqual([
      { scheduledTaskId: TASK, occurrence: SINCE, holder: HERE, replaces: null },
    ]);
    expect(result).toEqual({ answered: [{ environmentId: PEER, holder: PEER }], unchecked: [] });
  }),
);

it.effect("a claim under a policy names it, and brings back the vote", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const policyRevision = { at: SINCE, environmentId: PEER };
    const vote = { policyRevision, incarnation: "records-of-peer", grant: 8 };
    const result = yield* claim({
      underPolicy: { policyRevision, grant: 7 },
      answer: (call) => {
        asked.push(call.arguments);
        return Effect.succeedSome({ holder: HERE, vote });
      },
    });
    expect(asked).toEqual([
      {
        scheduledTaskId: TASK,
        occurrence: SINCE,
        holder: HERE,
        replaces: null,
        policyRevision,
        grant: 7,
      },
    ]);
    expect(result).toEqual({
      answered: [{ environmentId: PEER, holder: HERE, vote }],
      unchecked: [],
    });
  }),
);

it.effect.each([
  {
    name: "the link expired",
    input: { linked: "expired" as const, answer: () => Effect.succeedNone },
    reason: "The link has expired.",
  },
  {
    name: "it predates claims",
    input: { answer: () => Effect.succeedNone },
    reason: "It does not offer the scheduled-task claim tool.",
  },
  {
    name: "the call fails",
    input: {
      answer: () =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "capability_denied", message: "Read-only link." }),
        ),
    },
    reason: "Read-only link.",
  },
])("a peer does not confirm a claim when $name", ({ input, reason }) =>
  claim(input).pipe(
    Effect.map((result) => {
      expect(result).toEqual({ answered: [], unchecked: [{ environmentId: PEER, reason }] });
    }),
  ),
);

it.effect("retries an unreadable check response once inside the read timeout budget", () => {
  let calls = 0;
  return check({
    peerVersion: SAME_VERSION,
    answer: () => {
      calls += 1;
      if (calls === 1) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "peer_framing_error",
            executed: "unknown",
            message: "Truncated MCP response.",
          }),
        );
      }
      return peerTask({ at: OCCURRENCE, outcome: "completed", occurrence: OCCURRENCE })();
    },
  }).pipe(
    Effect.map((result) => {
      expect(calls).toBe(2);
      expect(result.ranOn).toBe(PEER);
      expect(result.unchecked).toEqual([]);
      expect(result.otherVersion).toEqual([]);
    }),
  );
});

it.effect(
  "stops after one retry when unreadable framing persists and bounds both attempts by 20s",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const persistent = yield* check({
        peerVersion: SAME_VERSION,
        answer: () => {
          calls += 1;
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "peer_framing_error",
              executed: "unknown",
              message: "Truncated MCP response.",
            }),
          );
        },
      });
      expect(calls).toBe(2);
      expect(persistent.otherVersion).toEqual([]);
      expect(persistent.unchecked).toEqual([
        { environmentId: PEER, reason: "Truncated MCP response." },
      ]);

      let slowCalls = 0;
      const fiber = yield* Effect.forkChild(
        check({
          peerVersion: SAME_VERSION,
          answer: () => {
            slowCalls += 1;
            return slowCalls === 1
              ? Effect.sleep("12 seconds").pipe(
                  Effect.andThen(
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "peer_framing_error",
                        executed: "unknown",
                        message: "Truncated MCP response.",
                      }),
                    ),
                  ),
                )
              : Effect.never;
          },
        }),
      );
      yield* TestClock.adjust("12 seconds");
      yield* TestClock.adjust("8 seconds");
      const timedOut = yield* Fiber.join(fiber);
      expect(slowCalls).toBe(2);
      expect(timedOut.unchecked).toEqual([
        { environmentId: PEER, reason: "It did not answer in time." },
      ]);
      expect(timedOut.otherVersion).toEqual([]);
    }),
);

it.effect(
  "caches decoded claimProtocol per (environmentId, serverVersion) and invalidates on version change or decoded overwrite",
  () => {
    let version = OTHER_VERSION;
    let mode: "ok" | "framing" | "nullList" | "newerProtocol" = "ok";
    const serviceLayer = peerCheckLayer(
      { linked: "reachable" },
      {
        callWithVersion: decodedWithVersion(
          () => {
            if (mode === "framing") {
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "peer_framing_error",
                  executed: "unknown",
                  message: "Truncated MCP response.",
                }),
              );
            }
            if (mode === "nullList") return Effect.succeed({ tasks: null });
            if (mode === "newerProtocol") {
              return Effect.succeed({
                tasks: [{ scheduledTaskId: TASK, lastRun: null }],
                claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL + 1,
              });
            }
            return peerTask(null)();
          },
          () => version,
        ) as never,
        recordResultSchemaFailure: (_environmentId, tool, schemaPath) =>
          Effect.succeed({
            failure: new OrchestratorMcpFailure({
              code: version === SAME_VERSION ? "peer_schema_error" : "version_mismatch",
              message: version === SAME_VERSION ? SCHEMA_DEFECT : MISMATCH,
              tool,
              schemaPath,
              executed: "unknown",
            }),
            peerVersionMatches: version === SAME_VERSION,
            serverVersion: version,
          }),
      },
    );
    return Effect.gen(function* () {
      const service = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
      const runCheck = () =>
        service.check({ taskId: TASK, peers: [PEER], occurrence: OCCURRENCE, since: SINCE });

      // 1. Decode matching protocol on OTHER_VERSION (9.0.0) -> cached under (PEER, 9.0.0).
      expect((yield* runCheck()).otherVersion).toEqual([]);

      // 2. Transient framing error and null task list on same OTHER_VERSION stay plain unchecked.
      mode = "framing";
      expect((yield* runCheck()).otherVersion).toEqual([]);
      mode = "nullList";
      expect((yield* runCheck()).otherVersion).toEqual([]);
      expect(yield* service.unconfirmedWitnessSupport({ taskId: TASK, peers: [PEER] })).toEqual([]);

      // 3. Peer moves to UPGRADED_VERSION (9.1.0) without a decoded response -> cache miss -> otherVersion.
      version = UPGRADED_VERSION;
      mode = "framing";
      expect((yield* runCheck()).otherVersion).toEqual([PEER]);
      expect(yield* service.unconfirmedWitnessSupport({ taskId: TASK, peers: [PEER] })).toEqual([
        PEER,
      ]);

      // 4. Dev worktree on SAME_VERSION overwrites cached matching protocol when protocol changes.
      version = SAME_VERSION;
      mode = "ok";
      expect((yield* runCheck()).otherVersion).toEqual([]);
      mode = "newerProtocol";
      expect((yield* runCheck()).otherVersion).toEqual([PEER]);
      mode = "framing";
      expect((yield* runCheck()).otherVersion).toEqual([PEER]);
      mode = "ok";
      expect((yield* runCheck()).otherVersion).toEqual([]);
    }).pipe(Effect.provide(serviceLayer));
  },
);

it.effect(
  "leaves otherVersion empty across 2-node and 3-node same-version checks with unreadable replies on one or all links",
  () =>
    Effect.gen(function* () {
      const twoNode = yield* check({
        peers: [PEER],
        peerVersion: SAME_VERSION,
        answer: () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "peer_framing_error",
              executed: "unknown",
              message: "Truncated MCP response.",
            }),
          ),
      });
      expect(twoNode.otherVersion).toEqual([]);
      expect(twoNode.unchecked.map((u) => u.environmentId)).toEqual([PEER]);

      const threeNodeOneBroken = yield* check({
        peers: [PEER, PEER_B],
        peerVersion: SAME_VERSION,
        answer: ({ environmentId }) =>
          environmentId === PEER_B ? Effect.succeed({ tasks: null }) : peerTask(null)(),
      });
      expect(threeNodeOneBroken.otherVersion).toEqual([]);
      expect(threeNodeOneBroken.unchecked.map((u) => u.environmentId)).toEqual([PEER_B]);

      const threeNodeAllBroken = yield* check({
        peers: [PEER, PEER_B],
        peerVersion: SAME_VERSION,
        answer: ({ environmentId }) =>
          environmentId === PEER
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "peer_framing_error",
                  executed: "unknown",
                  message: "Truncated MCP response.",
                }),
              )
            : Effect.succeed({ tasks: null }),
      });
      expect(threeNodeAllBroken.otherVersion).toEqual([]);
      expect(threeNodeAllBroken.unchecked.map((u) => u.environmentId)).toEqual([PEER, PEER_B]);
    }),
);

// A machine counts the witness only on a claim protocol that has one; anything else is unconfirmed.
it.effect.each([
  {
    name: "on this claim protocol",
    answer: { tasks: [], claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL },
    confirmed: true,
  },
  {
    name: "on the protocol before witnesses",
    answer: { tasks: [], claimProtocol: 1 },
    confirmed: false,
  },
  { name: "naming no protocol", answer: { tasks: [] }, confirmed: false },
  {
    name: "unlinked",
    linked: "none" as const,
    answer: { tasks: [], claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL },
    confirmed: false,
  },
  {
    name: "failing to answer with version mismatch",
    answer: Effect.fail(
      new OrchestratorMcpFailure({ code: "version_mismatch", message: MISMATCH }),
    ),
    peerVersion: OTHER_VERSION,
    confirmed: false,
  },
  {
    name: "failing to answer with framing error on the same version",
    answer: Effect.fail(
      new OrchestratorMcpFailure({
        code: "peer_framing_error",
        executed: "unknown",
        message: "Truncated MCP response.",
      }),
    ),
    peerVersion: SAME_VERSION,
    confirmed: true,
  },
  {
    name: "returning an unreadable task list on the same version",
    answer: { tasks: null },
    peerVersion: SAME_VERSION,
    confirmed: true,
  },
  {
    name: "unreachable on the same version",
    answer: Effect.fail(
      new OrchestratorMcpFailure({
        code: "unreachable",
        executed: "no",
        message: "Peer is unreachable.",
      }),
    ),
    peerVersion: SAME_VERSION,
    confirmed: false,
  },
])(
  "a peer $name confirms witness support: $confirmed",
  ({ answer, linked, peerVersion, confirmed }) =>
    Effect.gen(function* () {
      const service = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
      const unconfirmed = yield* service.unconfirmedWitnessSupport({
        taskId: TASK,
        peers: [PEER],
      });
      expect(unconfirmed).toEqual(confirmed ? [] : [PEER]);
    }).pipe(
      Effect.provide(
        peerCheckLayer(
          { linked: linked ?? "reachable" },
          {
            callWithVersion: decodedWithVersion(
              () => (Effect.isEffect(answer) ? answer : Effect.succeed(answer)),
              () => peerVersion,
            ) as never,
          },
        ),
      ),
    ),
);
