import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  compareScheduledTaskSharedRevisions,
  ScheduledTaskClaimPolicy,
  ScheduledTaskError,
  type ScheduledTaskClaimVote,
  type ScheduledTaskOneMachineDecision,
  type ScheduledTaskSharedRevision,
} from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { holdsQuorum, type ClaimRoster } from "./claimQuorum.ts";
import * as ClaimVoterFile from "./ClaimVoterFile.ts";
import type * as SharedTaskPeerCheck from "./SharedTaskPeerCheck.ts";

// Occurrence claims outlive every watch of their occurrence: a slow machine may still ask about one.
const CLAIM_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export interface OccurrenceClaim {
  readonly taskId: ScheduledTaskId;
  /** An ISO time; a fixed time's has no offset and is read in this machine's zone. */
  readonly occurrence: string;
  readonly holder: EnvironmentId;
  readonly replaces: EnvironmentId | null;
  /** The machine asking. */
  readonly by: EnvironmentId;
  /** This machine's last run failed and nobody stopped it. */
  readonly lastRunFailed?: boolean;
  /** The claim policy `by` counts votes by. */
  readonly policyRevision?: ScheduledTaskSharedRevision | undefined;
  /** The grant `by` hands on, so a request that arrives late cannot take a newer one. */
  readonly grant?: number | undefined;
}

export interface OccurrenceClaimAnswer {
  /** The machine that holds the occurrence after the call. */
  readonly holder: EnvironmentId;
  /** Present when a claim under a policy was recorded: only then is the answer a vote. */
  readonly vote?: ScheduledTaskClaimVote | undefined;
}

export interface OneMachinePlan extends ClaimRoster {
  /** Where this machine stands in `order`; its length when the task leaves this machine out. */
  readonly rank: number;
  /** The policy `order` and `members` come from; null: the project's machine order decides. */
  readonly policy: ScheduledTaskClaimPolicy | null;
}

interface VoterRow {
  readonly incarnation: string;
  /** When it took this identity. Records of runs due before then may be lost. */
  readonly since: string;
  readonly grants: number;
}

const WALL_CLOCK_SLOT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const FURTHEST_ZONE_AHEAD_MS = 14 * 60 * 60 * 1_000;

/** The earliest an occurrence can have come due, in whichever zone its wall-clock time was read. */
const earliestDueMs = (occurrence: string) =>
  WALL_CLOCK_SLOT.test(occurrence)
    ? Date.parse(`${occurrence}Z`) - FURTHEST_ZONE_AHEAD_MS
    : Date.parse(occurrence);

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/**
 * The names an occurrence's record may have here. Under a policy a wall-clock time stays as it is:
 * read in this machine's zone, a laptop that travels would vote on it once per zone.
 */
const recordNames = (occurrence: string) => ({
  instant: isoOf(Date.parse(occurrence)),
  underPolicy: WALL_CLOCK_SLOT.test(occurrence) ? occurrence : isoOf(Date.parse(occurrence)),
});

const PolicyJson = Schema.fromJsonString(ScheduledTaskClaimPolicy);
const decodePolicy = Schema.decodeUnknownEffect(PolicyJson);
const encodePolicy = Schema.encodeEffect(PolicyJson);

const claimError = (message: string, taskId: ScheduledTaskId, cause?: unknown) =>
  new ScheduledTaskError({ message, taskId, ...(cause === undefined ? {} : { cause }) });

/**
 * This machine's records of which machine holds each occurrence of a one-machine task, and the
 * round in which it collects the other machines' records to run one.
 */
export const make = Effect.fn("OccurrenceClaims.make")(function* (options: {
  readonly here: EnvironmentId;
  readonly askPeers: SharedTaskPeerCheck.SharedTaskPeerCheck["Service"]["claim"];
}) {
  const { here, askPeers } = options;
  const sql = yield* SqlClient.SqlClient;
  const voterFile = yield* ClaimVoterFile.ClaimVoterFile;
  const random = yield* SecureRandom.SecureRandom;
  // One durable write at a time: another's would end this one's sync mode, and the count in the file
  // must never fall behind a later claim's.
  const durableLock = yield* Semaphore.make(1);

  // Which machine holds an occurrence of a one-machine task. Every machine keeps a copy, so one
  // that cannot reach the holder still learns of it from the others.
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_occurrence_claims (
      task_id TEXT NOT NULL,
      occurrence_at TEXT NOT NULL,
      holder_environment_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      offered_at TEXT,
      grant_number INTEGER,
      PRIMARY KEY (task_id, occurrence_at)
    )
  `;
  const columns = (yield* sql<{
    name: string;
  }>`PRAGMA table_info(scheduled_task_occurrence_claims)`).map((column) => column.name);
  if (!columns.includes("offered_at")) {
    yield* sql`ALTER TABLE scheduled_task_occurrence_claims ADD COLUMN offered_at TEXT`;
  }
  // Which of this machine's grants the record is; null for one recorded without a claim policy.
  if (!columns.includes("grant_number")) {
    yield* sql`ALTER TABLE scheduled_task_occurrence_claims ADD COLUMN grant_number INTEGER`;
  }
  // Kept whether or not this machine has the task: one that only votes gets no copy of it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_claim_policies (
      task_id TEXT PRIMARY KEY,
      policy_json TEXT NOT NULL
    )
  `;
  // Claims for runs named before pruned_before are refused, as their records may be gone.
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_claim_voter (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      incarnation TEXT NOT NULL,
      since TEXT NOT NULL,
      grants INTEGER NOT NULL,
      pruned_before TEXT NOT NULL DEFAULT ''
    )
  `;

  const readPolicy = Effect.fnUntraced(function* (taskId: ScheduledTaskId) {
    const [row] = yield* sql<{ readonly policy_json: string }>`
      SELECT policy_json FROM scheduled_task_claim_policies WHERE task_id = ${taskId}
    `;
    return row === undefined ? null : yield* decodePolicy(row.policy_json);
  });

  const policies = sql<{ readonly policy_json: string }>`
    SELECT policy_json FROM scheduled_task_claim_policies ORDER BY task_id
  `.pipe(Effect.flatMap(Effect.forEach((row) => decodePolicy(row.policy_json))));

  // The database syncs its log only at checkpoints, so a power cut could take back a vote this
  // machine already gave. SQLite refuses to change this inside a transaction.
  const durably = <A, E, R>(commit: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.all([
        sql<{ readonly synchronous: number }>`PRAGMA synchronous`,
        sql<{ readonly fullfsync: number }>`PRAGMA fullfsync`,
      ]).pipe(Effect.tap(sql`PRAGMA synchronous = FULL`), Effect.tap(sql`PRAGMA fullfsync = ON`)),
      () => commit,
      ([[sync], [full]]) =>
        sql
          .unsafe(`PRAGMA synchronous = ${sync?.synchronous ?? 1}`)
          .pipe(
            Effect.andThen(sql.unsafe(`PRAGMA fullfsync = ${full?.fullfsync ?? 0}`)),
            Effect.ignore({ log: true }),
          ),
    );

  const applyPolicy = Effect.fn("OccurrenceClaims.applyPolicy")(
    function* (policy: ScheduledTaskClaimPolicy) {
      const encoded = yield* encodePolicy(policy);
      return yield* durably(
        sql.withTransaction(
          Effect.gen(function* () {
            const stored = yield* readPolicy(policy.taskId);
            if (
              stored !== null &&
              compareScheduledTaskSharedRevisions(policy.revision, stored.revision) <= 0
            ) {
              return false;
            }
            yield* sql`
              INSERT INTO scheduled_task_claim_policies (task_id, policy_json)
              VALUES (${policy.taskId}, ${encoded})
              ON CONFLICT (task_id) DO UPDATE SET policy_json = excluded.policy_json
            `;
            return true;
          }),
        ),
      );
    },
    (effect, policy) =>
      effect.pipe(
        durableLock.withPermits(1),
        Effect.mapError((cause) =>
          claimError("Could not store the scheduled task's claim policy.", policy.taskId, cause),
        ),
      ),
  );

  // Who this machine votes as. Its database went back in time when the file counts more grants than
  // the database or names another voter: votes may be lost, so it continues under a new identity,
  // which no policy names yet. The database is written first, so a crash between the two shows.
  const currentVoter = Effect.gen(function* () {
    const [row] = yield* sql<VoterRow>`
      SELECT incarnation, since, grants FROM scheduled_task_claim_voter
    `;
    const file = yield* voterFile.read;
    if (row !== undefined && file?.incarnation === row.incarnation && file.grants <= row.grants) {
      return row;
    }
    const incarnation = yield* random.uuidV4();
    const fresh: VoterRow = {
      incarnation,
      since: DateTime.formatIso(yield* DateTime.now),
      grants: 0,
    };
    yield* sql`
      INSERT INTO scheduled_task_claim_voter (singleton, incarnation, since, grants)
      VALUES (1, ${fresh.incarnation}, ${fresh.since}, ${fresh.grants})
      ON CONFLICT (singleton) DO UPDATE SET
        incarnation = excluded.incarnation, since = excluded.since, grants = excluded.grants
    `;
    yield* voterFile.write({ incarnation, grants: 0 });
    if (row !== undefined || file !== null) {
      yield* Effect.logWarning(
        "This machine's claim records went back in time; it votes again once a claim policy names its new identity",
        { incarnation, previous: file?.incarnation ?? row?.incarnation },
      );
    }
    return fresh;
  });

  // Why this machine does not answer a claim made under a policy; null: it may record it.
  const refusalUnderPolicy = Effect.fnUntraced(function* (input: OccurrenceClaim, voter: VoterRow) {
    const policy = yield* readPolicy(input.taskId);
    if (policy === null) return "It has no claim policy for this task.";
    if (
      input.policyRevision === undefined ||
      compareScheduledTaskSharedRevisions(policy.revision, input.policyRevision) !== 0
    ) {
      return "It follows another revision of this task's claim policy.";
    }
    if (!policy.runners.includes(input.by) || !policy.runners.includes(input.holder)) {
      return "The task's claim policy does not let that machine run it.";
    }
    if (earliestDueMs(input.occurrence) < Date.parse(voter.since)) {
      return "That run was due before this machine's claim records begin.";
    }
    const [row] = yield* sql<{ readonly pruned_before: string }>`
      SELECT pruned_before FROM scheduled_task_claim_voter
    `;
    return recordNames(input.occurrence).underPolicy < (row?.pruned_before ?? "")
      ? "That run is too old to claim."
      : null;
  });

  // A takeover changes the holder's own copy first, so every other copy may trust it; that copy
  // agrees only while this machine offers the occurrence, once it left it to others, or once its
  // run failed after reaching a chat. Age never counts: a run being claimed or started looks idle
  // to watchers, and one cut off while starting may have started its chat.
  const agreesToLose = (input: OccurrenceClaim, recordName: string, dueAt: string) =>
    sql<{ readonly gave_up: number; readonly failed_in_chat: number }>`
      SELECT
        EXISTS (
          SELECT 1 FROM scheduled_task_occurrence_claims
          WHERE task_id = ${input.taskId} AND occurrence_at = ${recordName}
            AND holder_environment_id = ${here} AND offered_at IS NOT NULL
        ) OR EXISTS (
          SELECT 1 FROM scheduled_task_runs r
          WHERE r.task_id = ${input.taskId} AND r.scheduled_for = ${dueAt}
            AND r.outcome = 'skipped'
            AND r.skip_reason IN (
              'unconfirmed', 'ran_elsewhere', 'outcome_unknown', 'other_version'
            )
        ) AS gave_up,
        COALESCE((
          SELECT scheduled_for = ${dueAt} AND thread_id IS NOT NULL
          FROM scheduled_task_runs
          WHERE task_id = ${input.taskId} AND outcome <> 'skipped'
          ORDER BY started_at DESC, run_id DESC LIMIT 1
        ), 0) AS failed_in_chat
    `.pipe(
      Effect.map(
        ([row]) =>
          row !== undefined &&
          (row.gave_up === 1 || (input.lastRunFailed === true && row.failed_in_chat === 1)),
      ),
    );

  // Writes the claim when the occurrence is free, already `holder`'s, or given up by `replaces`.
  const write = Effect.fnUntraced(function* (
    input: OccurrenceClaim,
    recordName: string,
    grantNumber: number | null,
  ) {
    const claimedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.holder !== input.by) {
      return yield* sql`
        UPDATE scheduled_task_occurrence_claims
        SET holder_environment_id = ${input.holder}, claimed_at = ${claimedAt},
          offered_at = NULL, grant_number = ${grantNumber}
        WHERE task_id = ${input.taskId} AND occurrence_at = ${recordName}
          AND holder_environment_id = ${input.by} AND grant_number IS ${input.grant ?? null}
        RETURNING task_id
      `;
    }
    const agreed =
      input.replaces !== here ||
      input.by === here ||
      (yield* agreesToLose(input, recordName, recordNames(input.occurrence).instant));
    return yield* sql`
      INSERT INTO scheduled_task_occurrence_claims
        (task_id, occurrence_at, holder_environment_id, claimed_at, grant_number)
      VALUES (${input.taskId}, ${recordName}, ${input.holder}, ${claimedAt}, ${grantNumber})
      ON CONFLICT (task_id, occurrence_at) DO UPDATE SET
        holder_environment_id = excluded.holder_environment_id,
        claimed_at = excluded.claimed_at,
        offered_at = NULL,
        grant_number = excluded.grant_number
      WHERE holder_environment_id = excluded.holder_environment_id
        OR (holder_environment_id = ${input.replaces} AND ${agreed ? 1 : 0} = 1)
      RETURNING task_id
    `;
  });

  const holderOf = (input: OccurrenceClaim, recordName: string) =>
    sql<{ readonly holder_environment_id: EnvironmentId }>`
      SELECT holder_environment_id FROM scheduled_task_occurrence_claims
      WHERE task_id = ${input.taskId} AND occurrence_at = ${recordName}
    `.pipe(
      Effect.map(
        ([row]) =>
          row?.holder_environment_id ?? {
            refused:
              input.holder === input.by
                ? "That run is too old to claim."
                : "This machine holds no claim on that run to hand on.",
          },
      ),
    );

  const retentionStart = Effect.map(DateTime.now, (now) =>
    isoOf(DateTime.toEpochMillis(now) - CLAIM_RETENTION_MS),
  );

  const claimWithoutPolicy = Effect.fnUntraced(function* (input: OccurrenceClaim) {
    if ((yield* readPolicy(input.taskId)) !== null) {
      return { refused: "This task's claims must name its claim policy." };
    }
    const recordName = recordNames(input.occurrence).instant;
    yield* write(input, recordName, null);
    yield* sql`
      DELETE FROM scheduled_task_occurrence_claims
      WHERE claimed_at < ${yield* retentionStart}
        AND task_id NOT IN (SELECT task_id FROM scheduled_task_claim_policies)
    `;
    const holder = yield* holderOf(input, recordName);
    return typeof holder === "string" ? { holder } : holder;
  }, sql.withTransaction);

  const claimUnderPolicy = Effect.fnUntraced(function* (
    input: OccurrenceClaim,
    policyRevision: ScheduledTaskSharedRevision,
    voter: VoterRow,
  ) {
    // By the run's own time and never back: once a record is gone, its run can't be claimed again.
    yield* sql`
      UPDATE scheduled_task_claim_voter SET pruned_before = MAX(pruned_before, ${yield* retentionStart})
    `;
    yield* sql`
      DELETE FROM scheduled_task_occurrence_claims
      WHERE occurrence_at < (SELECT pruned_before FROM scheduled_task_claim_voter)
        AND task_id IN (SELECT task_id FROM scheduled_task_claim_policies)
    `;
    const refused = yield* refusalUnderPolicy(input, voter);
    if (refused !== null) return { refused };
    const recordName = recordNames(input.occurrence).underPolicy;
    const grant = voter.grants + 1;
    const written = yield* write(input, recordName, grant);
    const holder = yield* holderOf(input, recordName);
    if (typeof holder !== "string") return holder;
    if (written.length === 0) return { holder };
    yield* sql`UPDATE scheduled_task_claim_voter SET grants = ${grant}`;
    return { holder, vote: { policyRevision, incarnation: voter.incarnation, grant } };
  }, sql.withTransaction);

  const answerUnderPolicy = Effect.fnUntraced(function* (
    input: OccurrenceClaim,
    policyRevision: ScheduledTaskSharedRevision,
  ) {
    const voter = yield* currentVoter;
    const answer = yield* durably(claimUnderPolicy(input, policyRevision, voter));
    // Counted before anyone learns of it. A vote this machine could not count is not given.
    if ("vote" in answer) {
      yield* voterFile.write({ incarnation: answer.vote.incarnation, grants: answer.vote.grant });
    }
    return answer;
  }, durableLock.withPermits(1));

  const answerClaim = Effect.fnUntraced(
    function* (input: OccurrenceClaim) {
      if (!Number.isFinite(Date.parse(input.occurrence))) {
        return { refused: "The occurrence is not a valid time." };
      }
      if (input.holder !== input.by && input.replaces !== input.by) {
        return { refused: "A machine may only claim a run for itself or hand on its own." };
      }
      return input.policyRevision === undefined
        ? yield* claimWithoutPolicy(input)
        : yield* answerUnderPolicy(input, input.policyRevision);
    },
    (effect, input) =>
      Effect.mapError(effect, (cause) =>
        claimError("Could not record who holds the scheduled task run.", input.taskId, cause),
      ),
  );

  /** One machine's claim on this machine's record; see `ScheduledTaskService.claimOccurrence`. */
  const claim = Effect.fn("OccurrenceClaims.claim")(function* (
    input: OccurrenceClaim,
  ): Effect.fn.Return<OccurrenceClaimAnswer, ScheduledTaskError> {
    const answer = yield* answerClaim(input);
    return "refused" in answer ? yield* claimError(answer.refused, input.taskId) : answer;
  });

  // This machine's own claim, by whichever name its record has.
  const ownClaim = (taskId: ScheduledTaskId, occurrence: string) => {
    const names = recordNames(occurrence);
    return sql`task_id = ${taskId} AND holder_environment_id = ${here}
      AND occurrence_at IN (${names.instant}, ${names.underPolicy})`;
  };

  // Gives up this machine's own claim, so a machine that reaches a quorum may take it.
  const release = (taskId: ScheduledTaskId, occurrence: string) =>
    sql`DELETE FROM scheduled_task_occurrence_claims WHERE ${ownClaim(taskId, occurrence)}`.pipe(
      Effect.mapError((cause) =>
        claimError("Could not release the scheduled task run.", taskId, cause),
      ),
    );

  /**
   * For a run that ended before any chat could start: another machine may take the occurrence over
   * until this one claims it again. The claim stays, since a deleted one would let a machine win
   * while its own copy, which every takeover trusts, still names this machine.
   */
  const offer = (taskId: ScheduledTaskId, occurrence: string, now: DateTime.DateTime) =>
    sql`
      UPDATE scheduled_task_occurrence_claims
      SET offered_at = ${DateTime.formatIso(DateTime.toUtc(now))}
      WHERE ${ownClaim(taskId, occurrence)}
    `.pipe(
      Effect.mapError((cause) =>
        claimError("Could not offer the scheduled task run to other machines.", taskId, cause),
      ),
    );

  /**
   * Claims an occurrence on this machine's copy and the members', taking it from `replaces` only
   * once that machine's own copy agreed. `holder` is this machine only with a quorum of copies;
   * otherwise the machine to watch, or null when it saw none. Without a quorum it hands what it
   * took to a holder ahead of it, never behind, so two machines never hand to each other.
   */
  const claimRound = Effect.fn("OccurrenceClaims.claimRound")(function* (
    taskId: ScheduledTaskId,
    occurrence: string,
    plan: OneMachinePlan,
    replaces: EnvironmentId | null,
  ) {
    const { policy } = plan;
    const unchecked: Array<ScheduledTaskOneMachineDecision["unchecked"][number]> = [];
    const named = { taskId, occurrence, ...(policy && { policyRevision: policy.revision }) };
    const own = { ...named, holder: here, replaces };
    const refusedHere = (reason: string) => ({
      holder: null,
      unchecked: [...unchecked, { environmentId: here, reason }],
    });
    if (policy !== null) {
      // Before any other machine gives up its claim to one that may not hold it.
      const refused = yield* currentVoter.pipe(
        Effect.flatMap((voter) => refusalUnderPolicy({ ...own, by: here }, voter)),
        durableLock.withPermits(1),
        Effect.mapError((cause) =>
          claimError("Could not read this machine's claim records.", taskId, cause),
        ),
      );
      if (refused !== null) return refusedHere(refused);
    }
    const incarnations = new Map(
      policy?.voters.map((voter) => [voter.environmentId, voter.incarnation]),
    );
    // The copies that name this machine, and those among them that count.
    const granted = new Map<EnvironmentId, number | undefined>();
    const votes = new Set<EnvironmentId>();
    const others: Array<EnvironmentId> = [];
    const count = (environmentId: EnvironmentId, { holder, vote }: OccurrenceClaimAnswer) => {
      if (holder !== here) {
        others.push(holder);
        return;
      }
      granted.set(environmentId, vote?.grant);
      if (
        policy === null ||
        (vote !== undefined &&
          vote.incarnation === incarnations.get(environmentId) &&
          compareScheduledTaskSharedRevisions(vote.policyRevision, policy.revision) === 0)
      ) {
        votes.add(environmentId);
      }
    };
    if (replaces !== null) {
      const consent = yield* askPeers({ ...own, peers: [replaces] });
      unchecked.push(...consent.unchecked);
      const agreed = consent.answered[0];
      if (agreed?.holder !== here) return { holder: agreed?.holder ?? replaces, unchecked };
      count(replaces, agreed);
    }
    const local = yield* answerClaim({ ...own, by: here });
    if ("refused" in local) {
      return policy === null
        ? yield* claimError(local.refused, taskId)
        : refusedHere(local.refused);
    }
    count(here, local);
    // Under a policy this machine's own record must name it, whether or not it is a vote. That record
    // changes only with this machine's consent, so a vote that a late request moves wins nothing.
    if (policy === null || local.holder === here) {
      const answer = yield* askPeers({
        ...own,
        peers: plan.members.filter((id) => id !== here && id !== replaces),
      });
      unchecked.push(...answer.unchecked);
      for (const peer of answer.answered) count(peer.environmentId, peer);
      if (holdsQuorum(plan, votes)) return { holder: here, unchecked };
    }
    const placeOf = (id: EnvironmentId) => {
      const index = plan.order.indexOf(id);
      return index === -1 ? plan.order.length : index;
    };
    const holder = others.toSorted((a, b) => placeOf(a) - placeOf(b))[0];
    if (holder === undefined) {
      yield* release(taskId, occurrence);
      return { holder: null, unchecked };
    }
    if (placeOf(holder) < plan.rank) {
      const handOn = { ...named, holder, replaces: here };
      // One that is refused moved on meanwhile, so there is nothing left of it to hand on.
      yield* Effect.forEach(
        granted,
        ([environmentId, grant]) =>
          environmentId === here
            ? Effect.asVoid(answerClaim({ ...handOn, grant, by: here }))
            : Effect.asVoid(askPeers({ ...handOn, grant, peers: [environmentId] })),
        { concurrency: "unbounded", discard: true },
      );
    }
    return { holder, unchecked };
  });

  // Checked at the start too, so a loss is noticed before new runs come due. Without its file this
  // machine only gives no votes under a policy, which each claim then reports.
  yield* currentVoter.pipe(
    Effect.catch((cause) => Effect.logWarning("Could not read the claim voter file", { cause })),
  );

  return { readPolicy, policies, applyPolicy, claim, release, offer, claimRound };
});
