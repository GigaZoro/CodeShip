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

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SharedTaskPeerCheck from "./SharedTaskPeerCheck.ts";

const TASK = ScheduledTaskId.make("scheduled-task:shared");
const PEER = EnvironmentId.make("environment-peer");
const HERE = EnvironmentId.make("environment-here");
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

/** As the real client answers: decoded with the schema the call asks for. */
const decodedAs =
  (answer: PeerAnswer) =>
  (call: { readonly environmentId: EnvironmentId; readonly success: Schema.Decoder<unknown> }) => {
    const decode = Schema.decodeUnknownEffect(call.success);
    return answer(call).pipe(
      Effect.flatMap((value) =>
        decode(value).pipe(
          Effect.mapError(
            () => new OrchestratorMcpFailure({ code: "version_mismatch", message: MISMATCH }),
          ),
        ),
      ),
    );
  };

const check = (
  input: PeerSetup & {
    readonly answer: PeerAnswer;
    readonly occurrence?: string;
    readonly peerVersionMatches?: boolean;
    readonly failureCode?: OrchestratorMcpFailure["code"];
  },
) =>
  Effect.gen(function* () {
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
        call: decodedAs(input.answer) as never,
        recordResultSchemaFailure: (_environmentId, tool, schemaPath) =>
          Effect.succeed({
            failure: new OrchestratorMcpFailure({
              code: input.failureCode ?? "peer_schema_error",
              message: input.failureCode === "version_mismatch" ? MISMATCH : SCHEMA_DEFECT,
              tool,
              schemaPath,
              executed: "unknown",
            }),
            peerVersionMatches: input.peerVersionMatches ?? false,
          }),
      }),
    ),
  );

const claim = (
  input: PeerSetup & {
    readonly answer: (call: {
      readonly arguments: unknown;
    }) => Effect.Effect<Option.Option<unknown>, OrchestratorMcpFailure>;
  },
) =>
  Effect.gen(function* () {
    const service = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
    return yield* service.claim({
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
  ({ lastRun, fields, ranOn, working, noWork, liveRuns }) =>
    check({ answer: peerTask(lastRun, fields) }).pipe(
      Effect.map((result) => {
        expect(result.ranOn).toBe(ranOn);
        expect(result.working).toBe(working);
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
  },
])(
  "a peer that names occurrences: $name",
  ({ lastRun, fields, ranOn, working, noWork, liveRuns }) =>
    check({ answer: peerTask(lastRun, fields) }).pipe(
      Effect.map((result) => {
        expect(result.ranOn).toBe(ranOn);
        expect(result.working).toBe(working);
        expect(result.noWork).toEqual(noWork ?? null);
        expect(result.liveRunsElsewhere).toEqual(
          liveRuns === undefined ? [] : [{ environmentId: PEER, liveRuns }],
        );
      }),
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
    name: "an unknown version returns an undecodable entry",
    input: {
      answer: () =>
        Effect.succeed({
          tasks: [{ id: TASK }],
          claimProtocol: SCHEDULED_TASK_CLAIM_PROTOCOL,
        }),
    },
    reason: SCHEMA_DEFECT,
    otherVersion: true,
  },
  {
    name: "another version returns an undecodable entry and names the older side",
    input: {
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
    name: "it predates lastRun",
    input: { answer: () => Effect.succeed({ tasks: [{ scheduledTaskId: TASK }] }) },
    reason: SCHEMA_DEFECT,
    otherVersion: true,
  },
  {
    name: "its answer is not a list of tasks",
    input: { answer: () => Effect.succeed({ tasks: null }) },
    reason: SCHEMA_DEFECT,
    otherVersion: true,
  },
  {
    name: "its answer about the task does not decode",
    input: { answer: peerTask({ at: OCCURRENCE, outcome: "paused" }) },
    reason: SCHEMA_DEFECT,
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
    name: "failing to answer",
    answer: Effect.fail(
      new OrchestratorMcpFailure({ code: "version_mismatch", message: MISMATCH }),
    ),
    confirmed: false,
  },
])("a peer $name confirms witness support: $confirmed", ({ answer, linked, confirmed }) =>
  Effect.gen(function* () {
    const service = yield* SharedTaskPeerCheck.SharedTaskPeerCheck;
    const unconfirmed = yield* service.unconfirmedWitnessSupport({ taskId: TASK, peers: [PEER] });
    expect(unconfirmed).toEqual(confirmed ? [] : [PEER]);
  }).pipe(
    Effect.provide(
      peerCheckLayer(
        { linked: linked ?? "reachable" },
        {
          call: decodedAs(() =>
            Effect.isEffect(answer) ? answer : Effect.succeed(answer),
          ) as never,
        },
      ),
    ),
  ),
);
