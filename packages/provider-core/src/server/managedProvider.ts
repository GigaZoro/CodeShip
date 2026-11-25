import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderHost from "./ProviderHost.ts";
import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
  withoutResetFields,
} from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

/**
 * A provider check ran out of time. That says nothing new about the provider: while a machine is
 * busy, starting any process can stall for minutes.
 */
export class ProviderCheckTimeout extends Data.TaggedError("ProviderCheckTimeout")<{
  readonly message: string;
}> {}

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
}

const UNATTENDED_RECHECK_MAX_DELAY_MS = 60 * 60 * 1000;
const NO_UNATTENDED_RECHECK = { attempts: 0, dueAtMs: 0 };
// A machine stall seen on a Mac lasted five minutes: three checks of one instance timed out in it.
const KEPT_TIMED_OUT_CHECKS = 3;

const isUnusable = (snapshot: ServerProvider) =>
  !snapshot.installed || snapshot.status === "error" || snapshot.auth.status === "unauthenticated";

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  if (snapshot.usageLimits === usageLimits) {
    return snapshot;
  }
  const { usageLimits: _previous, ...rest } = snapshot;
  return usageLimits ? { ...rest, usageLimits } : rest;
}

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ServerProvider, ServerSettingsError | ProviderCheckTimeout>;
  readonly checkUsageLimits?: Effect.Effect<ServerProvider["usageLimits"]>;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
  }) => Effect.Effect<void>;
  readonly refreshInterval?: Duration.Input;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  readonly checkProviderOnSettingsChange?: (previous: Settings, next: Settings) => boolean;
}): Effect.fn.Return<
  ManagedServerProvider,
  ServerSettingsError,
  Scope.Scope | ProviderHost.ProviderHost
> {
  const host = yield* ProviderHost.ProviderHost;
  const refreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshQueued = yield* Ref.make<symbol | null>(null);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const initialSettings = yield* input.getSettings;
  const initialSnapshot = yield* input.initialSnapshot(initialSettings);
  const snapshotStateRef = yield* Ref.make<ProviderSnapshotState>({
    snapshot: initialSnapshot,
    enrichmentGeneration: 0,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const finishedCheckRef = yield* Ref.make<{
    readonly settings: Settings;
    readonly timeoutsSince: number;
  } | null>(null);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const scope = yield* Effect.scope;

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    nextSnapshot: ServerProvider,
  ) {
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment must not revert usage updates newer than its input snapshot.
      const merged = withUsageLimits(nextSnapshot, state.snapshot.usageLimits);
      if (Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      return [merged, { ...state, snapshot: merged }] as const;
    });
    if (snapshotToPublish === null) {
      return;
    }
    yield* PubSub.publish(changesPubSub, snapshotToPublish);
  });

  const restartSnapshotEnrichment = Effect.fn("restartSnapshotEnrichment")(function* (
    settings: Settings,
    snapshot: ServerProvider,
    generation: number,
  ) {
    const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
    if (previousFiber) {
      yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore);
    }

    if (!input.enrichSnapshot || !snapshot.enabled) {
      return;
    }

    const fiber = yield* input
      .enrichSnapshot({
        settings,
        snapshot,
        getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
        publishSnapshot: (nextSnapshot) => publishEnrichedSnapshot(generation, nextSnapshot),
      })
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));

    yield* Ref.set(enrichmentFiberRef, fiber);
  });

  // Undefined keeps the published snapshot; a snapshot reports the timeout.
  const resolveTimedOutCheck = Effect.fn("ManagedServerProvider.resolveTimedOutCheck")(function* (
    settings: Settings,
    timeout: ProviderCheckTimeout,
  ) {
    const finished = yield* Ref.get(finishedCheckRef);
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    const timeoutsSince = (finished?.timeoutsSince ?? 0) + 1;
    if (finished !== null) yield* Ref.set(finishedCheckRef, { ...finished, timeoutsSince });
    const keep =
      finished !== null &&
      timeoutsSince <= KEPT_TIMED_OUT_CHECKS &&
      !input.haveSettingsChanged(finished.settings, settings);
    yield* Effect.logWarning(
      keep
        ? "Provider check timed out; keeping the last finished result."
        : "Provider check timed out.",
      { instanceId: snapshot.instanceId, timeoutsSince },
    );
    if (keep) return undefined;
    return {
      ...snapshot,
      installed: true,
      status: "error",
      message: timeout.message,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies ServerProvider;
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean },
  ) {
    const forceRefresh = options?.forceRefresh === true;
    const previousSettings = yield* Ref.get(settingsRef);
    if (!forceRefresh && !input.haveSettingsChanged(previousSettings, nextSettings)) {
      yield* Ref.set(settingsRef, nextSettings);
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      return { snapshot, probed: undefined };
    }

    if (
      !forceRefresh &&
      input.checkProviderOnSettingsChange?.(previousSettings, nextSettings) === false
    ) {
      const state = yield* Ref.get(snapshotStateRef);
      const nextGeneration = state.enrichmentGeneration + 1;
      yield* Ref.set(snapshotStateRef, {
        ...state,
        enrichmentGeneration: nextGeneration,
      });
      yield* Ref.set(settingsRef, nextSettings);
      yield* restartSnapshotEnrichment(nextSettings, state.snapshot, nextGeneration);
      return { snapshot: state.snapshot, probed: undefined };
    }

    const probedSnapshot = yield* input.checkProvider.pipe(
      Effect.tap(() => Ref.set(finishedCheckRef, { settings: nextSettings, timeoutsSince: 0 })),
      Effect.catchTags({
        ProviderCheckTimeout: (timeout) => resolveTimedOutCheck(nextSettings, timeout),
      }),
    );
    if (probedSnapshot === undefined) {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      return { snapshot, probed: undefined };
    }
    const { snapshot: nextSnapshot, generation: nextGeneration } = yield* Ref.modify(
      snapshotStateRef,
      (state) => {
        const generation = input.enrichSnapshot
          ? state.enrichmentGeneration + 1
          : state.enrichmentGeneration;
        // Failed reads retain limits only for the same account and original workspace.
        const previous = state.snapshot.auth;
        const differs = (a: string | undefined, b: string | undefined) =>
          a !== undefined && b !== undefined && a !== b;
        const switchedAccount =
          differs(probedSnapshot.auth.email?.toLowerCase(), previous.email?.toLowerCase()) ||
          (probedSnapshot.auth.workspaceId !== undefined &&
            probedSnapshot.auth.workspaceId !== previous.workspaceId);
        const usageLimits = switchedAccount
          ? probedSnapshot.usageLimits
          : resolveUsageLimitsAfterProbe({
              published: state.snapshot.usageLimits,
              probed: probedSnapshot.usageLimits,
            });
        const workspaceId =
          usageLimits === probedSnapshot.usageLimits ? undefined : state.snapshot.auth.workspaceId;
        const snapshot = withUsageLimits(
          workspaceId && !probedSnapshot.auth.workspaceId
            ? { ...probedSnapshot, auth: { ...probedSnapshot.auth, workspaceId } }
            : probedSnapshot,
          usageLimits,
        );
        return [
          { snapshot, generation },
          { snapshot, enrichmentGeneration: generation },
        ] as const;
      },
    );
    yield* Ref.set(settingsRef, nextSettings);
    yield* PubSub.publish(changesPubSub, nextSnapshot);
    yield* restartSnapshotEnrichment(nextSettings, nextSnapshot, nextGeneration);
    return { snapshot: nextSnapshot, probed: probedSnapshot.usageLimits };
  });
  const applySnapshot = (nextSettings: Settings, options?: { readonly forceRefresh?: boolean }) =>
    refreshSemaphore
      .withPermits(1)(applySnapshotBase(nextSettings, options))
      .pipe(Effect.map(({ snapshot }) => snapshot));

  // Providers call this on every token-usage tick, usually without changing the snapshot.
  const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = Effect.fnUntraced(
    function* (update) {
      const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
        const usageLimits = applyUsageLimitsUpdate({
          previous: state.snapshot.usageLimits,
          update,
          checkedAt: update.checkedAt,
        });
        if (usageLimits === state.snapshot.usageLimits) {
          return [null, state] as const;
        }
        const snapshot = withUsageLimits(state.snapshot, usageLimits);
        return [snapshot, { ...state, snapshot }] as const;
      });
      if (snapshotToPublish !== null) {
        yield* PubSub.publish(changesPubSub, snapshotToPublish);
      }
    },
  );

  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* () {
    const nextSettings = yield* input.getSettings;
    return yield* applySnapshot(nextSettings, { forceRefresh: true });
  });

  const readAfterRedemption = Effect.fn("ManagedServerProvider.readAfterRedemption")(function* (
    settings: Settings,
  ) {
    const [before, withdrawn] = yield* Ref.modify(snapshotStateRef, (state) => {
      const usageLimits = state.snapshot.usageLimits;
      const snapshot = withUsageLimits(
        state.snapshot,
        usageLimits && withoutResetFields(usageLimits),
      );
      const changed = snapshot === state.snapshot ? null : snapshot;
      const lastRead = usageLimits?.accountReadAt ?? usageLimits?.checkedAt;
      return [[lastRead, changed], { ...state, snapshot }] as const;
    });
    if (withdrawn !== null) yield* PubSub.publish(changesPubSub, withdrawn);
    yield* input.invalidateUsageCache ?? Effect.void;
    // Only the probe's own newer read confirms the reset: a failed probe keeps the usage before
    // it, which a streamed update may have refreshed meanwhile.
    const { probed } = yield* applySnapshotBase(settings, { forceRefresh: true });
    return probed !== undefined && probed.unavailable === undefined && probed.checkedAt !== before;
  });

  const refreshAfterRedemption = input.getSettings.pipe(
    Effect.flatMap((settings) => refreshSemaphore.withPermits(1)(readAfterRedemption(settings))),
    Effect.catchCause((cause) =>
      Effect.logWarning("Usage could not be read after a reset was used.", {
        errorTag: causeErrorTag(cause),
      }).pipe(Effect.as(false)),
    ),
    Effect.forkIn(scope),
  );

  const refreshUsage = Effect.fn("ManagedServerProvider.refreshUsage")(function* () {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (
      !snapshot.enabled ||
      !snapshot.usageLimits ||
      snapshot.usageLimits.unavailable?.reason === "unsupported"
    )
      return;
    // An in-flight refresh may have read cached usage, so one refresh waits behind it.
    const claim = Symbol();
    const release = Ref.update(usageRefreshQueued, (queued) => (queued === claim ? null : queued));
    yield* Effect.uninterruptibleMask((restore) =>
      Ref.modify(usageRefreshQueued, (queued) => [queued !== null, queued ?? claim]).pipe(
        Effect.flatMap((held) =>
          held
            ? Effect.void
            : restore(
                refreshSemaphore.withPermits(1)(
                  release.pipe(
                    Effect.andThen(input.invalidateUsageCache ?? Effect.void),
                    Effect.andThen(input.getSettings),
                    Effect.flatMap((settings) =>
                      applySnapshotBase(settings, { forceRefresh: true }),
                    ),
                  ),
                ),
              ).pipe(Effect.onInterrupt(() => release)),
        ),
      ),
    );
  });

  const needsUsageRecovery = (snapshot: ServerProvider) =>
    input.checkUsageLimits !== undefined &&
    snapshot.installed &&
    snapshot.status === "ready" &&
    snapshot.auth.status === "authenticated" &&
    snapshot.usageLimits?.unavailable?.reason === "probeFailed";

  const needsProviderRefresh = (snapshot: ServerProvider) =>
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" || input.refreshOnInterval(snapshot));

  const refreshOnInterval = Effect.fn("ManagedServerProvider.refreshOnInterval")(function* () {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!snapshot.enabled) return;
    if (!needsUsageRecovery(snapshot) || !input.checkUsageLimits) {
      if (needsProviderRefresh(snapshot)) {
        yield* applySnapshotBase(yield* input.getSettings, { forceRefresh: true });
      }
      return;
    }
    const probed = yield* input.checkUsageLimits;
    const next = yield* Ref.modify(snapshotStateRef, (state) => {
      const usageLimits = resolveUsageLimitsAfterProbe({
        published: state.snapshot.usageLimits,
        probed,
      });
      const snapshot = withUsageLimits(state.snapshot, usageLimits);
      return [snapshot, { ...state, snapshot }] as const;
    });
    yield* PubSub.publish(changesPubSub, next);
  });

  const unattendedRecheckRef = yield* Ref.make(NO_UNATTENDED_RECHECK);

  const shouldRefreshOnInterval = Effect.fn("ManagedServerProvider.shouldRefreshOnInterval")(
    function* (refreshIntervalMs: number) {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      const unusable = isUnusable(snapshot);
      // Before the eligibility check: a driver may skip healthy snapshots on the interval.
      if (!unusable) yield* Ref.set(unattendedRecheckRef, NO_UNATTENDED_RECHECK);
      // A disabled instance has nothing to probe; a periodic check would only
      // republish a snapshot that differs in checkedAt.
      if (!snapshot.enabled || (!needsUsageRecovery(snapshot) && !needsProviderRefresh(snapshot))) {
        return false;
      }
      const instanceId = snapshot.instanceId;
      const [genericDemand, instanceDemand] = yield* Effect.all([
        host.shouldRunBackgroundWork({ type: "provider-status" }),
        host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
      ]);
      if (genericDemand || instanceDemand) {
        yield* Ref.set(unattendedRecheckRef, NO_UNATTENDED_RECHECK);
        return true;
      }
      if (!unusable) return false;
      // Agents and scheduled tasks rely on this snapshot when no client is open,
      // so an unusable one is still re-checked, backing off while it stays unusable.
      const nowMs = yield* Clock.currentTimeMillis;
      const backoff = yield* Ref.get(unattendedRecheckRef);
      if (nowMs < backoff.dueAtMs) return false;
      yield* Ref.set(unattendedRecheckRef, {
        attempts: backoff.attempts + 1,
        dueAtMs:
          nowMs +
          Math.min(
            refreshIntervalMs * 2 ** (backoff.attempts + 1),
            UNATTENDED_RECHECK_MAX_DELAY_MS,
          ),
      });
      return true;
    },
  );

  const getRefreshInterval =
    input.refreshInterval !== undefined
      ? Effect.succeed(input.refreshInterval)
      : host.settings.get.pipe(
          Effect.map(
            (settings) =>
              resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
          ),
          Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
        );

  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  if (input.refreshInterval === undefined) {
    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) =>
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Stream.changes,
      Stream.runForEach(() => Queue.offer(refreshIntervalChanges, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
  }

  // A failed check must not end this subscription: the next settings change
  // retries, like the periodic and initial checks below.
  yield* Stream.runForEach(input.streamSettings, (nextSettings) =>
    Effect.asVoid(applySnapshot(nextSettings)).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.forkScoped);

  yield* Effect.forever(
    getRefreshInterval.pipe(
      Effect.flatMap((refreshInterval) => {
        const refreshIntervalMs = Duration.toMillis(Duration.fromInputUnsafe(refreshInterval));
        // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - races the interval against a settings-change signal, not a timeout
        return Effect.raceFirst(
          Effect.sleep(refreshIntervalMs <= 0 ? "60 seconds" : refreshInterval).pipe(
            Effect.as(true),
          ),
          Queue.take(refreshIntervalChanges).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((intervalElapsed) =>
            intervalElapsed && refreshIntervalMs > 0
              ? shouldRefreshOnInterval(refreshIntervalMs).pipe(
                  Effect.flatMap((shouldRefresh) =>
                    shouldRefresh
                      ? refreshSemaphore.withPermits(1)(refreshOnInterval())
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        );
      }),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* applySnapshot(initialSettings, { forceRefresh: true }).pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
    refresh: input
      .resolveMaintenance({ fresh: true })
      .pipe(Effect.andThen(refreshSnapshot), Effect.tapError(Effect.logError), Effect.orDie),
    applyUsageLimits,
    refreshUsage: refreshUsage(),
    refreshAfterRedemption,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
