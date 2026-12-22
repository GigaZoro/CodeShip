import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpSlotReservation } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** How long a chat offered a free slot has to take it before the slot goes to the next in line. */
export const OFFER_HOLD = Duration.minutes(30);
/** How long a reservation waits without room or a retry that renews it. */
export const RESERVATION_LAPSE = Duration.hours(24);

/**
 * A refused blocker launch holding its repository's next free slot for the chat that asked. Its
 * times are wall-clock milliseconds: they outlive the process and linked machines compare them.
 */
export interface SlotReservation {
  readonly requesterThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly repositoryKeys: ReadonlyArray<string>;
  /** Repository slots the launch itself needs; 0 when a unit-joining delegate shares its parent's slot. */
  readonly slots: number;
  /** Machine seats the launch itself needs. */
  readonly seats: number;
  readonly delegatingThreadId?: ThreadId;
  /** Identifies this blocked launch so multiple waits by one chat in a project never collide. */
  readonly scopeKey: string;
  readonly checkoutPath?: string;
  readonly createsWorktree: boolean;
  /** Shadow mode: this machine was full when it was last judged, so it holds a seat besides its slot. */
  readonly waitsForSeat: boolean;
  /** Its place in line, kept when a refused retry renews it. */
  readonly sinceMs: number;
  readonly renewedAtMs: number;
  readonly offeredAtMs?: number;
}

export type SlotReservationRequest = Omit<
  SlotReservation,
  "sinceMs" | "renewedAtMs" | "offeredAtMs"
>;

const expiresAtMs = (reservation: SlotReservation): number =>
  reservation.offeredAtMs === undefined
    ? reservation.renewedAtMs + Duration.toMillis(RESERVATION_LAPSE)
    : reservation.offeredAtMs + Duration.toMillis(OFFER_HOLD);

export const isLive = (reservation: SlotReservation, nowMs: number) =>
  expiresAtMs(reservation) > nowMs;

/**
 * Shadow mode: a place refused for its repository alone leaves seats to other repositories until
 * its offer. Enforce mode asks main's health instead (`RepoConcurrencyAdmission`).
 */
export const holdsSeat = (reservation: SlotReservation): boolean =>
  reservation.waitsForSeat || reservation.offeredAtMs !== undefined;

const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const toWire = (
  reservation: SlotReservation,
  effectiveSlots?: number,
): OrchestratorMcpSlotReservation => ({
  threadId: reservation.requesterThreadId,
  repositoryKeys: reservation.repositoryKeys,
  slots: Math.max(0, Math.floor(effectiveSlots ?? reservation.slots)),
  scopeKey: reservation.scopeKey,
  since: isoOf(reservation.sinceMs),
  expiresAt: isoOf(expiresAtMs(reservation)),
  ...(reservation.offeredAtMs === undefined ? {} : { offeredAt: isoOf(reservation.offeredAtMs) }),
});

export type SilentDropReason = "requester_deleted" | "requester_archived" | "offer_not_taken";

type ReservationDrop =
  | { readonly tell: Effect.Effect<boolean> }
  | { readonly silent: SilentDropReason };

/** Waiting blocker launches, one per chat, project and launch scope key, oldest first. */
export class RepoSlotReservations extends Context.Service<
  RepoSlotReservations,
  {
    readonly list: Effect.Effect<ReadonlyArray<SlotReservation>>;
    /** Holds a place in line, or renews the chat's place for this launch and asks for a new offer. */
    readonly register: (
      request: SlotReservationRequest,
      nowMs: number,
    ) => Effect.Effect<SlotReservation>;
    /** Keeps the chat's live place for a launch refused for other reasons, and asks for a new offer. */
    readonly renew: (
      requesterThreadId: ThreadId,
      projectId: ProjectId,
      scopeKey: string | undefined,
      nowMs: number,
    ) => Effect.Effect<SlotReservation | undefined>;
    /** Removes and returns the chat's reservation for this launch in the project, if it has one. */
    readonly take: (
      requesterThreadId: ThreadId,
      projectId: ProjectId,
      scopeKey: string | undefined,
    ) => Effect.Effect<SlotReservation | undefined>;
    /** Puts back a reservation whose start failed, unless the chat has registered again since. */
    readonly restore: (reservation: SlotReservation) => Effect.Effect<void>;
    // The rest do nothing once the chat has used or renewed the place since it was read.
    /** Runs `tell`, and holds the offer if it told the chat. The place cannot change meanwhile. */
    readonly offer: (
      reservation: SlotReservation,
      nowMs: number,
      tell: Effect.Effect<boolean>,
    ) => Effect.Effect<void>;
    /**
     * Removes the place once `ending.tell` succeeds, or silently only for a closed chat or expired
     * offer. The place cannot change meanwhile. Returns whether it was removed.
     */
    readonly drop: (
      reservation: SlotReservation,
      ending: ReservationDrop,
    ) => Effect.Effect<boolean>;
    readonly markWaitsForSeat: (
      reservation: SlotReservation,
      waitsForSeat: boolean,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/RepoSlotReservations") {}

export const normalizeScopeKey = (scopeKey: string | undefined): string => scopeKey?.trim() ?? "";

export const matchesLaunch = (
  reservation: Pick<SlotReservation, "requesterThreadId" | "projectId" | "scopeKey">,
  requesterThreadId: ThreadId | undefined,
  projectId: ProjectId,
  scopeKey: string | undefined,
): boolean =>
  requesterThreadId !== undefined &&
  reservation.requesterThreadId === requesterThreadId &&
  reservation.projectId === projectId &&
  normalizeScopeKey(reservation.scopeKey) === normalizeScopeKey(scopeKey);

const keyOf = (requesterThreadId: ThreadId, projectId: ProjectId, scopeKey: string | undefined) =>
  `${requesterThreadId}\u0000${projectId}\u0000${normalizeScopeKey(scopeKey)}`;

const decodeKeys = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String).check(Schema.isMinLength(1))),
);

// A type alias, not an interface: sql.insert takes a Record, which an interface does not satisfy.
type Row = {
  readonly requester_thread_id: string;
  readonly project_id: string;
  readonly repository_keys_json: string;
  readonly slots: number;
  readonly seats: number;
  readonly delegating_thread_id: string | null;
  readonly scope_key: string;
  readonly checkout_path: string | null;
  readonly creates_worktree: number;
  readonly waits_for_seat: number;
  readonly since_ms: number;
  readonly renewed_at_ms: number;
  readonly offered_at_ms: number | null;
};

const fromRow = (row: Row): SlotReservation | undefined => {
  const repositoryKeys = Option.getOrUndefined(decodeKeys(row.repository_keys_json));
  const scopeKey = normalizeScopeKey(row.scope_key);
  if (repositoryKeys === undefined || scopeKey === "") return undefined;
  return {
    requesterThreadId: ThreadId.make(row.requester_thread_id),
    projectId: ProjectId.make(row.project_id),
    repositoryKeys,
    slots: Math.max(0, Math.floor(row.slots)),
    seats: Math.max(1, Math.floor(row.seats)),
    ...(row.delegating_thread_id === null
      ? {}
      : { delegatingThreadId: ThreadId.make(row.delegating_thread_id) }),
    scopeKey,
    ...(row.checkout_path === null ? {} : { checkoutPath: row.checkout_path }),
    createsWorktree: row.creates_worktree !== 0,
    waitsForSeat: row.waits_for_seat !== 0,
    sinceMs: row.since_ms,
    renewedAtMs: row.renewed_at_ms,
    ...(row.offered_at_ms === null ? {} : { offeredAtMs: row.offered_at_ms }),
  };
};

const toRow = (reservation: SlotReservation): Row => ({
  requester_thread_id: reservation.requesterThreadId,
  project_id: reservation.projectId,
  repository_keys_json: JSON.stringify(reservation.repositoryKeys),
  slots: reservation.slots,
  seats: reservation.seats,
  delegating_thread_id: reservation.delegatingThreadId ?? null,
  scope_key: normalizeScopeKey(reservation.scopeKey),
  checkout_path: reservation.checkoutPath ?? null,
  creates_worktree: reservation.createsWorktree ? 1 : 0,
  waits_for_seat: reservation.waitsForSeat ? 1 : 0,
  since_ms: reservation.sinceMs,
  renewed_at_ms: reservation.renewedAtMs,
  offered_at_ms: reservation.offeredAtMs ?? null,
});

const make = Effect.fn("RepoSlotReservations.make")(function* (options?: {
  readonly persist?: boolean;
}) {
  const sql =
    options?.persist === false
      ? undefined
      : Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const byKey = new Map<string, SlotReservation>();
  if (sql !== undefined) {
    const rows = yield* sql<Row>`SELECT * FROM repo_slot_reservations`.pipe(
      Effect.catch((error) =>
        Effect.logError("repo-slot-reservations.load-failed", { error }).pipe(Effect.as([])),
      ),
    );
    for (const row of rows) {
      const reservation = fromRow(row);
      if (reservation === undefined) {
        yield* Effect.logWarning("repo-slot-reservations.unreadable-row", {
          requesterThreadId: row.requester_thread_id,
          projectId: row.project_id,
          scopeKey: row.scope_key,
        });
        continue;
      }
      byKey.set(
        keyOf(reservation.requesterThreadId, reservation.projectId, reservation.scopeKey),
        reservation,
      );
    }
  }
  // Memory and the table change together, so a remove cannot land before the insert it follows.
  const permit = yield* Semaphore.make(1);
  // Memory stays authoritative for this process: a failed write only costs the place on restart.
  const persist = (
    write: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>,
  ) =>
    sql === undefined
      ? Effect.void
      : write(sql).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            Effect.logError("repo-slot-reservations.write-failed", { error }),
          ),
        );
  const save = (reservation: SlotReservation) =>
    Effect.uninterruptible(
      Effect.sync(() =>
        byKey.set(
          keyOf(reservation.requesterThreadId, reservation.projectId, reservation.scopeKey),
          reservation,
        ),
      ).pipe(
        Effect.andThen(
          persist(
            (sql) => sql`INSERT INTO repo_slot_reservations ${sql.insert(toRow(reservation))}
              ON CONFLICT(requester_thread_id, project_id, scope_key) DO UPDATE SET
                repository_keys_json=excluded.repository_keys_json, slots=excluded.slots,
                seats=excluded.seats, delegating_thread_id=excluded.delegating_thread_id,
                checkout_path=excluded.checkout_path,
                creates_worktree=excluded.creates_worktree,
                waits_for_seat=excluded.waits_for_seat, since_ms=excluded.since_ms,
                renewed_at_ms=excluded.renewed_at_ms, offered_at_ms=excluded.offered_at_ms`,
          ),
        ),
      ),
    );

  const list = Effect.sync(() =>
    [...byKey.values()].toSorted(
      (a, b) =>
        a.sinceMs - b.sinceMs ||
        a.requesterThreadId.localeCompare(b.requesterThreadId) ||
        a.projectId.localeCompare(b.projectId) ||
        a.scopeKey.localeCompare(b.scopeKey),
    ),
  );

  const register = Effect.fn("RepoSlotReservations.register")(function* (
    request: SlotReservationRequest,
    nowMs: number,
  ) {
    const scopeKey = normalizeScopeKey(request.scopeKey);
    const existing = byKey.get(keyOf(request.requesterThreadId, request.projectId, scopeKey));
    const reservation: SlotReservation = {
      ...request,
      scopeKey,
      sinceMs: existing && isLive(existing, nowMs) ? existing.sinceMs : nowMs,
      renewedAtMs: nowMs,
    };
    yield* save(reservation);
    return reservation;
  }, permit.withPermits(1));

  const renew = Effect.fn("RepoSlotReservations.renew")(function* (
    requesterThreadId: ThreadId,
    projectId: ProjectId,
    scopeKey: string | undefined,
    nowMs: number,
  ) {
    const existing = byKey.get(keyOf(requesterThreadId, projectId, scopeKey));
    if (existing === undefined || !isLive(existing, nowMs)) return undefined;
    const { offeredAtMs: _offeredAtMs, ...place } = existing;
    const renewed: SlotReservation = { ...place, renewedAtMs: nowMs };
    yield* save(renewed);
    return renewed;
  }, permit.withPermits(1));

  const remove = Effect.fnUntraced(function* (
    requesterThreadId: ThreadId,
    projectId: ProjectId,
    scopeKey: string | undefined,
  ) {
    const normalizedScopeKey = normalizeScopeKey(scopeKey);
    const key = keyOf(requesterThreadId, projectId, normalizedScopeKey);
    const existing = byKey.get(key);
    if (existing === undefined) return undefined;
    byKey.delete(key);
    yield* persist(
      (sql) => sql`DELETE FROM repo_slot_reservations
          WHERE requester_thread_id=${requesterThreadId}
            AND project_id=${projectId}
            AND scope_key=${normalizedScopeKey}`,
    );
    return existing;
  }, Effect.uninterruptible);

  const take = Effect.fn("RepoSlotReservations.take")(function* (
    requesterThreadId: ThreadId,
    projectId: ProjectId,
    scopeKey: string | undefined,
  ) {
    return yield* remove(requesterThreadId, projectId, scopeKey);
  }, permit.withPermits(1));

  const restore = Effect.fn("RepoSlotReservations.restore")(function* (
    reservation: SlotReservation,
  ) {
    if (
      byKey.has(keyOf(reservation.requesterThreadId, reservation.projectId, reservation.scopeKey))
    ) {
      return;
    }
    yield* save(reservation);
  }, permit.withPermits(1));

  // A retry that renewed it meanwhile was judged later, so its own reading stands.
  const whileUnchanged = <A>(
    reservation: SlotReservation,
    use: (current: SlotReservation) => Effect.Effect<A>,
  ): Effect.Effect<A | undefined> =>
    permit.withPermits(1)(
      Effect.suspend(() => {
        const current = byKey.get(
          keyOf(reservation.requesterThreadId, reservation.projectId, reservation.scopeKey),
        );
        return current?.renewedAtMs === reservation.renewedAtMs ? use(current) : Effect.undefined;
      }),
    );

  return RepoSlotReservations.of({
    list,
    register,
    renew,
    take,
    restore,
    offer: Effect.fn("RepoSlotReservations.offer")((reservation, nowMs, tell) =>
      whileUnchanged(reservation, (current) =>
        Effect.flatMap(tell, (told) =>
          told ? save({ ...current, offeredAtMs: nowMs }) : Effect.void,
        ),
      ),
    ),
    drop: Effect.fn("RepoSlotReservations.drop")((reservation, ending) =>
      whileUnchanged(reservation, (current) =>
        "silent" in ending
          ? remove(current.requesterThreadId, current.projectId, current.scopeKey)
          : Effect.flatMap(ending.tell, (told) =>
              told
                ? remove(current.requesterThreadId, current.projectId, current.scopeKey)
                : Effect.undefined,
            ),
      ).pipe(Effect.map((removed) => removed !== undefined)),
    ),
    markWaitsForSeat: Effect.fn("RepoSlotReservations.markWaitsForSeat")(
      (reservation, waitsForSeat) =>
        whileUnchanged(reservation, (current) => save({ ...current, waitsForSeat })),
    ),
  });
});

export const layer = Layer.effect(
  RepoSlotReservations,
  Effect.andThen(SqlClient.SqlClient, make()),
);

/** Kept in memory only, for tests. */
export const layerMemory = Layer.effect(RepoSlotReservations, make({ persist: false }));
