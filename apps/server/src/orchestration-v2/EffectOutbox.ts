import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProviderSessionId,
  RunAttemptId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { EFFECT_TYPE_POLICY, effectTypesMatching } from "./EffectPolicy.ts";
import { forkParked } from "../serverActivation.ts";

const SteerDelivery = Schema.Literals([
  "queued",
  "unconfirmed",
  "accepted",
  "declined",
  "requires_new_turn",
]);
export type SteerDelivery = typeof SteerDelivery.Type;

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
  }),
  // This local receipt can never execute a provider call, even after a server restart.
  Schema.Struct({
    type: Schema.Literal("steer.delivery.reconcile"),
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    delivery: Schema.Literals(["requires_new_turn", "unconfirmed"]),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    /** Durable handoff evidence. A retry after acceptance only owes the mailbox receipt. */
    delivery: Schema.optional(SteerDelivery),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    /** The attempt this restart starts; absent on restarts queued by older servers. */
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("workspace.prepare"),
    runId: RunId,
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = effectTypesMatching(
  (policy) => policy.processLoss === "replay",
);
export const PROCESS_BOUND_EFFECT_TYPES = effectTypesMatching(
  (policy) => policy.processLoss === "retire",
);
export const DELIVERED_BEFORE_DETACH_EFFECT_TYPES = effectTypesMatching(
  (policy) => policy.deliverBeforeDetach,
);
const PROVIDER_START_EFFECT_TYPES = effectTypesMatching((policy) => policy.slowClass === "start");
const SLOW_EFFECT_TYPES = effectTypesMatching((policy) => policy.slowClass !== "normal");
const TITLE_EFFECT_TYPES = effectTypesMatching((policy) => policy.lane === "title");

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

/** One per source run, so queueing it again re-arms the same effect instead of adding a second. */
export const restartContinuationEffectId = (sourceRunId: RunId) =>
  `effect:restart-continuation:${sourceRunId}`;

export const restartContinuationEffect = (input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly sourceRunId: RunId;
  readonly processLossCount?: number;
  readonly availableAt?: DateTime.Utc;
}): PendingOrchestrationEffectV2 => ({
  id: restartContinuationEffectId(input.sourceRunId),
  commandId: input.commandId,
  threadId: input.threadId,
  request: {
    type: "provider-runtime.continue",
    sourceRunId: input.sourceRunId,
    ...(input.processLossCount === undefined ? {} : { processLossCount: input.processLossCount }),
  },
  ...(input.availableAt === undefined ? {} : { availableAt: input.availableAt }),
});

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface SlowEffectClaimLimit {
  /** Running slow effects (title generation, provider starts) allowed; see `SLOW_EFFECT_TYPES`. */
  readonly maxRunningSlowEffects?: number;
  /** How long a worker waits on one effect; one claimed longer ago no longer holds a worker. */
  readonly workerSlotWait?: Duration.Duration;
}

export interface CancelledClaim {
  readonly effectId: string;
  readonly workerId: string | null;
}

export interface CancelUnsettledEffects {
  readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
  readonly reason: string;
  /** Preserve a user's still unsent steer in the held queue when Stop wins. */
  readonly holdUnsentSteers?: boolean;
  /** A Stop belongs to the targeted run and its turns, never the next run on the thread. */
  readonly target?:
    | { readonly runId?: RunId; readonly providerTurnIds: ReadonlyArray<ProviderTurnId> }
    | { readonly providerSessionId: ProviderSessionId }
    | { readonly requestId: RuntimeRequestId };
}

export interface EffectOutboxV2Shape {
  readonly awaitAvailable: Effect.Effect<void>;
  readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** A message's first steer sets queue order. Its latest records delivery evidence. */
  readonly steersForMessages: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly advanceSteer: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly from: "queued" | "unconfirmed";
    readonly to: Exclude<SteerDelivery, "queued">;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly cancelUnsettled: (
    input: CancelUnsettledEffects & {
      readonly threadId: ThreadId;
      readonly exceptCommandId?: CommandId;
    },
  ) => Effect.Effect<ReadonlyArray<CancelledClaim>, EffectOutboxError>;
  readonly signalCancellations: (claims: ReadonlyArray<CancelledClaim>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string, workerId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string, workerId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  /** Pending or running effects of these types on these threads, oldest first. */
  readonly listUnsettled: (input: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  /** From now on only effects of these types are claimed; a shutdown uses it to deliver and stop. */
  readonly restrictClaimsTo: (
    effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>,
  ) => Effect.Effect<void>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (
    input: SlowEffectClaimLimit & {
      readonly workerId: string;
      readonly excludeRestartContinuations?: boolean;
    },
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (
    input?: SlowEffectClaimLimit,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = yield* Queue.dropping<void>(64);
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    let claimableTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]> | undefined;
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const notifyAvailable = (count = 1) =>
      Queue.offerAll(
        available,
        Array.from({ length: Math.min(64, Math.max(0, Math.floor(count))) }, () => undefined),
      ).pipe(Effect.asVoid);
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      now: DateTime.Utc,
      availableBefore?: string,
      excludeRestartContinuations = false,
      { maxRunningSlowEffects, workerSlotWait }: SlowEffectClaimLimit = {},
    ) => {
      // A running row's updated_at is when it was claimed.
      const claimedAfter =
        workerSlotWait === undefined
          ? undefined
          : DateTime.formatIso(DateTime.subtractDuration(now, workerSlotWait));
      return sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND ${
          claimableTypes === undefined
            ? sql`1 = 1`
            : sql`candidate.effect_type IN ${sql.in(claimableTypes)}`
        }
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                -- Stop may preempt queued provider delivery. Checkpoints and rollbacks stay ordered.
                AND NOT (candidate.effect_type = 'provider-turn.interrupt'
                  AND active.effect_type IN ('provider-turn.start', 'provider-turn.restart', 'provider-turn.steer'))
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`(active.effect_type != 'provider-runtime.continue'
                      OR active.available_at <= ${DateTime.formatIso(now)})`
                }
              )
            )
            AND (
              (
                candidate.effect_type IN ${sql.in(TITLE_EFFECT_TYPES)}
                AND active.effect_type IN ${sql.in(TITLE_EFFECT_TYPES)}
              )
              OR
              (
                candidate.effect_type NOT IN ${sql.in(TITLE_EFFECT_TYPES)}
                AND active.effect_type NOT IN ${sql.in(TITLE_EFFECT_TYPES)}
              )
            )
        )
        AND ${
          maxRunningSlowEffects === undefined
            ? sql`1 = 1`
            : sql`(
                candidate.effect_type NOT IN ${sql.in(SLOW_EFFECT_TYPES)}
                OR (
                  candidate.effect_type IN ${sql.in(PROVIDER_START_EFFECT_TYPES)}
                  AND (
                    SELECT COUNT(*)
                    FROM orchestration_v2_effect_outbox AS running_start
                    WHERE running_start.status = 'running'
                      AND running_start.effect_type IN ${sql.in(PROVIDER_START_EFFECT_TYPES)}
                      AND ${
                        claimedAfter === undefined
                          ? sql`1 = 1`
                          : sql`running_start.updated_at > ${claimedAfter}`
                      }
                  ) < ${maxRunningSlowEffects}
                )
                OR (
                  candidate.effect_type IN ${sql.in(TITLE_EFFECT_TYPES)}
                  AND (
                    SELECT COUNT(*)
                    FROM orchestration_v2_effect_outbox AS running_slow
                    WHERE running_slow.status = 'running'
                      AND running_slow.effect_type IN ${sql.in(SLOW_EFFECT_TYPES)}
                      AND ${
                        claimedAfter === undefined
                          ? sql`1 = 1`
                          : sql`running_slow.updated_at > ${claimedAfter}`
                      }
                  ) < ${maxRunningSlowEffects}
                )
              )`
        }
      `;
    };

    const claimKey = (effectId: string, workerId: string) => JSON.stringify([effectId, workerId]);
    const cancellationSignal = (effectId: string, workerId: string) => {
      const key = claimKey(effectId, workerId);
      const existing = cancellationSignals.get(key);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(key, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    // Once the provider has accepted or refused a steer, only the local receipt remains.
    // A session sweep must preserve that receipt in its original FIFO position.
    const steerPhase = sql`CASE WHEN effect_type = 'provider-turn.steer' AND json_valid(payload_json)
      THEN json_extract(payload_json, '$.delivery') END`;
    const pendingReceipt = sql`coalesce(${steerPhase} IN ('accepted', 'declined', 'requires_new_turn'), 0)`;
    // Store the local follow-up in the transaction that revokes the worker. The old
    // worker may never unwind. A missing legacy phase never proves that a send was safe.
    const reconcileSteers = Effect.fn("EffectOutbox.reconcileSteers")(function* (
      ids: ReadonlyArray<string>,
      now: string,
      recoverUnsent: boolean,
    ) {
      if (ids.length === 0) return;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox
          (effect_id,command_id,thread_id,effect_type,payload_json,status,attempt_count,
           available_at,created_at,updated_at)
        SELECT e.effect_id || ':receipt', 'command:' || e.effect_id || ':receipt',
          e.thread_id, 'steer.delivery.reconcile',
          json_set(e.payload_json, '$.type', 'steer.delivery.reconcile', '$.delivery',
            CASE WHEN json_extract(e.payload_json, '$.delivery') IN ('queued', 'requires_new_turn')
              THEN 'requires_new_turn' ELSE 'unconfirmed' END),
          'pending', 0, ${now}, ${now}, ${now}
        FROM orchestration_v2_effect_outbox e
        WHERE e.effect_id IN ${sql.in(ids)}
          AND e.effect_type = 'provider-turn.steer'
          AND e.status IN ('cancelled', 'failed')
          AND CASE WHEN json_valid(e.payload_json) THEN
            (json_extract(e.payload_json, '$.delivery') = 'unconfirmed'
            OR json_extract(e.payload_json, '$.delivery') IS NULL
            OR (${recoverUnsent ? 1 : 0} = 1 AND json_extract(e.payload_json, '$.delivery') IN ('queued','requires_new_turn')))
          ELSE 0 END
          AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m
            WHERE m.thread_id = e.thread_id AND m.message_id = json_extract(e.payload_json, '$.messageId'))
        ORDER BY e.rowid
        ON CONFLICT(effect_id) DO NOTHING
      `;
    });
    const service: EffectOutboxV2Shape = {
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* Effect.forEach(
            effects,
            (effect) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(
                  effect.request.type === "provider-turn.steer"
                    ? { ...effect.request, delivery: "queued" }
                    : effect.request,
                )},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO UPDATE SET
                command_id = excluded.command_id,
                payload_json = excluded.payload_json,
                status = 'pending',
                attempt_count = 0,
                available_at = excluded.available_at,
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = excluded.updated_at,
                completed_at = NULL,
                last_error = NULL
              -- A run a later restart cuts again needs resuming again. Its id stays the run's
              -- so waiters on the resume find it; an unsettled one is the same resume.
              WHERE orchestration_v2_effect_outbox.effect_type = 'provider-runtime.continue'
                AND orchestration_v2_effect_outbox.status IN ('succeeded', 'failed', 'cancelled')
            `,
            { concurrency: 1, discard: true },
          );
          // EventSink owns the corresponding post-commit notification.
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      awaitAvailable: Queue.take(available),
      notifyAvailable,
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      steersForMessages: (threadId, messageIds) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.steer'
            AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.messageId') END
              IN (SELECT value FROM json_each(${JSON.stringify(messageIds)}))
          ORDER BY rowid ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("steers-for-messages", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "steers-for-messages", cause }),
          ),
        ),
      advanceSteer: Effect.fn("EffectOutbox.advanceSteer")(
        function* ({ effectId, workerId, from, to }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET payload_json = json_set(payload_json, '$.delivery', ${to}), updated_at = ${now}
            WHERE effect_id = ${effectId} AND effect_type = 'provider-turn.steer'
              AND status = 'running' AND lease_owner = ${workerId}
              AND coalesce(json_extract(payload_json, '$.delivery'), 'queued') = ${from}
            RETURNING effect_id
          `;
          return rows.length === 1;
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "advance-steer", cause })),
      ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({ threadId, effectTypes, reason, target, exceptCommandId, holdUnsentSteers }) {
          if (effectTypes.length === 0) return [];
          const matchesOwner =
            target === undefined
              ? sql`1 = 1`
              : "requestId" in target
                ? sql`json_extract(payload_json, '$.requestId') = ${target.requestId}`
                : "providerSessionId" in target
                  ? sql`json_extract(payload_json, '$.providerSessionId') = ${target.providerSessionId}`
                  : sql`CASE
              WHEN effect_type IN ('provider-turn.steer', 'provider-turn.interrupt')
                THEN ${
                  target.providerTurnIds.length === 0
                    ? sql`0`
                    : sql`json_extract(payload_json, '$.providerTurnId') IN ${sql.in(target.providerTurnIds)}`
                }
              WHEN effect_type = 'provider-runtime.continue'
                THEN json_extract(payload_json, '$.sourceRunId') = ${target.runId ?? null}
              ELSE json_extract(payload_json, '$.runId') = ${target.runId ?? null}
            END`;
          const now = DateTime.formatIso(yield* DateTime.now);
          // Stop can interrupt a blocked local receipt. Keep its idempotency key
          // and position, and revoke its worker so the interrupt can go first.
          // A session sweep leaves local receipts alone.
          const preemptReceipt = target !== undefined && "providerTurnIds" in target;
          // The command may publish after this effect ID has already been re-armed.
          // Snapshot the lease in the same statement that fences it off.
          const rows = yield* sql<{
            readonly effect_id: string;
            readonly worker_id: string | null;
          }>`
            WITH targets AS MATERIALIZED (
              SELECT effect_id, lease_owner FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
              AND (NOT ${pendingReceipt} OR (${preemptReceipt ? 1 : 0} AND status = 'running'))
              AND ${exceptCommandId === undefined ? sql`1 = 1` : sql`command_id != ${exceptCommandId}`}
              AND ${matchesOwner}
            )
            UPDATE orchestration_v2_effect_outbox
            SET status = CASE WHEN ${pendingReceipt} THEN 'pending' ELSE 'cancelled' END,
                lease_owner = NULL, lease_expires_at = NULL,
                completed_at = CASE WHEN ${pendingReceipt} THEN NULL ELSE ${now} END,
                updated_at = ${now}, last_error = ${reason}
            WHERE effect_id IN (SELECT effect_id FROM targets)
            RETURNING effect_id, (SELECT lease_owner FROM targets
              WHERE targets.effect_id = orchestration_v2_effect_outbox.effect_id) AS worker_id
          `;
          if (effectTypes.includes("provider-turn.steer")) {
            yield* reconcileSteers(
              rows.map((row) => row.effect_id),
              now,
              holdUnsentSteers === true,
            );
          }
          return rows.map(({ effect_id, worker_id }) => ({
            effectId: effect_id,
            workerId: worker_id,
          }));
        },
        sql.withTransaction,
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (claims) {
        const effectIds = claims.map(({ effectId }) => effectId);
        yield* Effect.forEach(
          claims,
          ({ effectId, workerId }) => {
            if (workerId === null) return Effect.void;
            const key = claimKey(effectId, workerId);
            const signal = cancellationSignals.get(key);
            cancellationSignals.delete(key);
            return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(effectIds.length);
      }),
      awaitCancellation: (effectId, workerId) =>
        Deferred.await(cancellationSignal(effectId, workerId)),
      clearCancellation: (effectId, workerId) =>
        Effect.sync(() => {
          cancellationSignals.delete(claimKey(effectId, workerId));
        }),
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Register before reading. A continuation or local receipt can be re-armed before the
        // previous claim publishes, so a signal is a reason to re-read its durable state.
        while (true) {
          const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
          settledSignals.set(effectId, signal);
          const row = Option.getOrUndefined(yield* service.get(effectId));
          if (row?.status !== "pending" && row?.status !== "running") {
            return yield* signalSettled([effectId]);
          }
          yield* Deferred.await(signal);
          if (
            row.request.type !== "provider-runtime.continue" &&
            row.request.type !== "provider-turn.steer"
          )
            return;
        }
      }),
      listUnsettled: Effect.fn("EffectOutbox.listUnsettled")(
        function* ({ threadIds, effectTypes }) {
          if (threadIds.length === 0 || effectTypes.length === 0) return [];
          const rows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('pending', 'running')
              AND thread_id IN ${sql.in(threadIds)}
              AND effect_type IN ${sql.in(effectTypes)}
            ORDER BY rowid ASC
          `.pipe(NodeSqliteClient.readOnly);
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "list-unsettled", cause })),
      ),
      restrictClaimsTo: (effectTypes) =>
        Effect.sync(() => {
          claimableTypes = [...effectTypes];
        }).pipe(Effect.andThen(notifyAvailable())),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        // A grouped shutdown usually retired every process-bound effect already. Avoid
        // starting a redundant writer transaction when nothing remains to reconcile.
        const remaining = yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE status = 'running' OR (status = 'pending' AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)})
          LIMIT 1`;
        if (remaining.length === 0) return { requeued: 0, cancelled: 0 };
        const now = DateTime.formatIso(yield* DateTime.now);
        const { cancelledRows, failedRows, requeuedRows } = yield* sql.withTransaction(
          Effect.gen(function* () {
            // A recorded queued phase proves that no provider could have received the
            // operation. The old process's session is gone. Resume only the local follow-up,
            // at the same FIFO position and with its original idempotency key.
            yield* sql`
              UPDATE orchestration_v2_effect_outbox
              SET payload_json = json_set(payload_json, '$.delivery', 'requires_new_turn')
              WHERE status IN ('pending', 'running') AND effect_type = 'provider-turn.steer'
                AND ${steerPhase} = 'queued'
                AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m
                  WHERE m.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND m.message_id = json_extract(orchestration_v2_effect_outbox.payload_json, '$.messageId'))
            `;
            const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE status IN ('pending', 'running')
            AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
            AND NOT ${pendingReceipt}
          RETURNING effect_id
        `;
            const exhausted = sql.or(
              REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.map(
                (type) =>
                  sql`(effect_type = ${type} AND attempt_count >= ${EFFECT_TYPE_POLICY[type].maxAttempts})`,
              ),
            );
            const failedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'failed', lease_owner = NULL, lease_expires_at = NULL,
              completed_at = ${now}, updated_at = ${now},
              last_error = json_object('_tag', 'EffectCrashBudgetExceeded',
                'message', 'Retry budget exhausted after process loss.', 'attempts', attempt_count)
          WHERE status = 'running' AND ((${exhausted}) OR
            (${pendingReceipt} AND attempt_count >= ${EFFECT_TYPE_POLICY["provider-turn.steer"].maxAttempts}))
          RETURNING effect_id
        `;
            const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND (effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)} OR ${pendingReceipt})
          RETURNING effect_id
        `;
            yield* reconcileSteers(
              cancelledRows.map((row) => row.effect_id),
              now,
              false,
            );
            return { cancelledRows, failedRows, requeuedRows };
          }),
        );
        const settled = [...cancelledRows, ...failedRows].map((row) => row.effect_id);
        if (settled.length > 0) yield* signalSettled(settled);
        const availableCount = requeuedRows.length + settled.length;
        if (availableCount > 0) yield* notifyAvailable(availableCount);
        return { requeued: requeuedRows.length, cancelled: cancelledRows.length };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({ workerId, excludeRestartContinuations = false, ...slowEffectLimit }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              updated_at = ${nowIso},
              last_error = NULL
            WHERE effect_id = (
              SELECT candidate.effect_id
              FROM orchestration_v2_effect_outbox AS candidate
              WHERE ${claimableCandidatePredicate(
                now,
                nowIso,
                excludeRestartContinuations,
                slowEffectLimit,
              )}
                AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
              ORDER BY (candidate.effect_type = 'provider-turn.interrupt') DESC,
                candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
              LIMIT 1
            )
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignal(row.effect_id, workerId);
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* (slowEffectLimit: SlowEffectClaimLimit = {}) {
          const now = yield* DateTime.now;
          const rows = yield* sql<{ readonly available_at: string | null }>`
            SELECT MIN(candidate.available_at) AS available_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(now, undefined, false, slowEffectLimit)}
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          const availableAt = rows[0]?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* ({ effectId, workerId }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(claimKey(effectId, workerId));
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({ effectId, workerId, error, delayMs }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = ${availableAt},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(claimKey(effectId, workerId));
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* ({ effectId, workerId, error }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql.withTransaction(
            Effect.gen(function* () {
              const failed = yield* sql<{
                readonly effect_id: string;
                readonly effect_type: string;
              }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id, effect_type
          `;
              if (failed[0]?.effect_type === "provider-turn.steer") {
                yield* reconcileSteers([effectId], now, true);
              }
              return failed;
            }),
          );
          if (rows.length === 1) {
            cancellationSignals.delete(claimKey(effectId, workerId));
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Live continuations retain their preceding intent's cumulative crash budget.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
