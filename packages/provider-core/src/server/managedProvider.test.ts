import { describe, it, assert } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "./ProviderHost.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";
import { makeUsageLimits } from "./usageLimits.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const fastModeCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",

    executable: "npm",

    args: ["install", "-g", "@openai/codex@latest"],

    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const enrichedSnapshot: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:02.000Z",
  models: [
    {
      slug: "composer-2",
      name: "Composer 2",
      isCustom: false,
      capabilities: fastModeCapabilities,
    },
  ],
};

const refreshedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:03.000Z",
  message: "Refreshed provider availability again.",
};

function layerProviderHost(input: {
  readonly runBackgroundWork: boolean | Effect.Effect<boolean>;
  readonly settings?: Pick<ProviderHost.ProviderHost["Service"], "settings">["settings"];
  readonly awaitServerReady?: Effect.Effect<void>;
}) {
  return Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: process.cwd(),
        baseDir: "/t3",
        stateDir: "/t3/userdata",
        providerStatusCacheDir: "/t3/caches",
        attachmentsDir: "/t3/userdata/attachments",
      },
      settings: input.settings ?? {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () =>
        typeof input.runBackgroundWork === "boolean"
          ? Effect.succeed(input.runBackgroundWork)
          : input.runBackgroundWork,
      ...(input.awaitServerReady ? { awaitServerReady: input.awaitServerReady } : {}),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );
}

const layerAlwaysRunTest = layerProviderHost({ runBackgroundWork: true });

const enrichedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshotSecond,
  checkedAt: "2026-04-10T00:00:04.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    },
  ],
};

describe("makeManagedServerProvider", () => {
  it.effect(
    "binds sparse observations to the original account across plan and same-plan switches",
    () =>
      Effect.gen(function* () {
        const account = (accountKey: string, plan: string): ServerProvider => ({
          ...refreshedSnapshot,
          usageLimits: {
            checkedAt: refreshedSnapshot.checkedAt,
            accountKey,
            plan,
            credits: { balance: "8", unlimited: false },
            windows: [],
          },
        });
        const a = account("A", "pro");
        const snapshot = yield* Ref.make(a);
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(a),
          checkProvider: Ref.get(snapshot),
          refreshOnInterval: false,
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        const publishA = yield* provider.bindUsageLimits;
        const update = {
          checkedAt: "2026-04-10T01:00:00.000Z",
          windows: [
            { id: "session", kind: "session" as const, label: "Session", usedPercent: 100 },
          ],
          credits: { balance: "0", unlimited: false },
        };
        yield* provider.refresh;
        yield* publishA(update);
        assert.strictEqual((yield* provider.getSnapshot).usageLimits?.credits?.balance, "0");
        for (const next of [account("B", "team"), account("C", "team"), account("C", "pro"), a]) {
          const old = yield* provider.bindUsageLimits;
          yield* Ref.set(snapshot, next);
          const switched = yield* provider.refresh;
          yield* old(update);
          yield* publishA(update);
          assert.strictEqual(yield* provider.getSnapshot, switched);
          assert.strictEqual(switched.usageLimits?.credits?.balance, "8");
        }
        const anonymous = {
          ...a,
          usageLimits: { checkedAt: a.checkedAt, plan: "pro", windows: [] },
        };
        yield* Ref.set(snapshot, anonymous);
        yield* provider.refresh;
        const unverified = yield* provider.bindUsageLimits;
        const refreshed = yield* provider.refresh;
        yield* unverified(update);
        assert.strictEqual(yield* provider.getSnapshot, refreshed);

        const sameLogin = (next: ServerProvider): ServerProvider => ({
          ...next,
          auth: { status: "authenticated", email: "shared@example.test" },
        });
        const unsupported = sameLogin({
          ...a,
          usageLimits: {
            checkedAt: a.checkedAt,
            windows: [],
            unavailable: { reason: "unsupported" },
          },
        });
        yield* Ref.set(snapshot, sameLogin(a));
        yield* provider.refresh;
        const originalSession = yield* provider.bindUsageLimits;
        for (const next of [account("B", "pro"), a]) {
          yield* Ref.set(snapshot, unsupported);
          yield* provider.refresh;
          const unknownSession = yield* provider.bindUsageLimits;
          yield* Ref.set(snapshot, sameLogin(next));
          const switched = yield* provider.refresh;
          yield* originalSession(update);
          yield* unknownSession(update);
          assert.strictEqual(yield* provider.getSnapshot, switched);
        }
      }).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect("retries usage reported by a status check after its first missing reading", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const provider = yield* makeManagedServerProvider<TestSettings>({
        resolveMaintenance: () => Effect.die("quota reads need no maintenance"),
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(refreshedSnapshot),
        readsUsageOnRefresh: true,
        checkProvider: Ref.updateAndGet(reads, (n) => n + 1).pipe(
          Effect.map((n) =>
            n === 1
              ? refreshedSnapshot
              : {
                  ...refreshedSnapshot,
                  usageLimits: {
                    checkedAt: refreshedSnapshot.checkedAt,
                    windows: [
                      { id: "session", kind: "session", label: "Session", usedPercent: 20 },
                    ],
                  },
                },
          ),
        ),
      });
      yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
      yield* provider.refreshUsage!;
      assert.strictEqual((yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent, 20);
    }).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect("invalidates cached usage and queues one refresh behind an in-flight refresh", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const cache = yield* Cache.makeWith(
          () =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(calls, (count) => count + 1);
              if (count === 2) {
                yield* Deferred.succeed(probeStarted, undefined);
                yield* Deferred.await(releaseProbe);
              }
              return {
                ...refreshedSnapshot,
                usageLimits: {
                  checkedAt: refreshedSnapshot.checkedAt,
                  windows: [
                    {
                      id: "five_hour",
                      kind: "session",
                      label: "Session",
                      usedPercent: count === 1 ? 20 : 100,
                    },
                  ],
                },
              } satisfies ServerProvider;
            }),
          { capacity: 1, timeToLive: () => "5 minutes" },
        );
        const warmed = yield* Cache.get(cache, "claude");
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.die("usage refresh must not resolve maintenance"),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(warmed),
          checkProvider: Cache.get(cache, "claude"),
          invalidateUsageCache: Cache.invalidateAll(cache),
          refreshOnInterval: false,
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        assert.strictEqual(yield* Ref.get(calls), 1);
        const refresh = yield* provider.refreshUsage!.pipe(Effect.forkChild);
        yield* Deferred.await(probeStarted);
        const queued = yield* provider.refreshUsage!.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const joined = yield* Deferred.make<void>();
        const waiter = yield* provider.refreshUsage!.pipe(
          Effect.andThen(Deferred.succeed(joined, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
        assert.isFalse(yield* Deferred.isDone(joined));
        assert.strictEqual(yield* Ref.get(calls), 2);
        assert.strictEqual((yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent, 20);
        yield* Deferred.succeed(releaseProbe, undefined);
        yield* Fiber.join(refresh);
        yield* Fiber.join(queued);
        yield* Fiber.join(waiter);
        assert.strictEqual(yield* Ref.get(calls), 3);
        assert.strictEqual((yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent, 100);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect("reads usage after a redemption past its caller, dropping the resets read before", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const invalidations = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const usage = (checkedAt: string, usedPercent: number) => ({
          checkedAt,
          windows: [{ id: "five_hour", kind: "session" as const, label: "Session", usedPercent }],
        });
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(calls, (count) => count + 1);
            if (count === 2) {
              yield* Deferred.succeed(probeStarted, undefined);
              yield* Deferred.await(releaseProbe);
              return {
                ...refreshedSnapshotSecond,
                usageLimits: {
                  checkedAt: refreshedSnapshotSecond.checkedAt,
                  windows: [],
                  unavailable: { reason: "probeFailed" },
                },
              } satisfies ServerProvider;
            }
            // The first read got the resets but not the usage.
            return count === 1
              ? ({
                  ...refreshedSnapshot,
                  usageLimits: {
                    checkedAt: refreshedSnapshot.checkedAt,
                    windows: [],
                    unavailable: { reason: "probeFailed" },
                    resetCredits: { availableCount: 1, credits: [] },
                  },
                } satisfies ServerProvider)
              : ({
                  ...enrichedSnapshotSecond,
                  usageLimits: usage(enrichedSnapshotSecond.checkedAt, 0),
                } satisfies ServerProvider);
          }),
          invalidateUsageCache: Ref.update(invalidations, (count) => count + 1),
          refreshOnInterval: false,
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        assert.isDefined((yield* provider.getSnapshot).usageLimits?.resetCredits);

        const read = yield* Deferred.make<Fiber.Fiber<boolean>>();
        const caller = yield* provider.refreshAfterRedemption.pipe(
          Effect.tap((fiber) => Deferred.succeed(read, fiber)),
          Effect.flatMap(Fiber.join),
          Effect.forkChild,
        );
        yield* Deferred.await(probeStarted);
        assert.isUndefined((yield* provider.getSnapshot).usageLimits?.resetCredits);
        // A streamed update is no read of the account, so it confirms no reset.
        yield* (yield* provider.bindUsageLimits)({
          ...usage("2026-04-10T00:00:02.500Z", 100),
          available: true,
        });
        assert.isUndefined((yield* provider.getSnapshot).usageLimits?.unavailable);
        yield* Fiber.interrupt(caller);
        yield* Deferred.succeed(releaseProbe, undefined);
        assert.isFalse(yield* Fiber.join(yield* Deferred.await(read)));
        const kept = (yield* provider.getSnapshot).usageLimits;
        assert.strictEqual(kept?.windows[0]?.usedPercent, 100);
        assert.isUndefined(kept?.resetCredits);

        assert.isTrue(yield* provider.refreshAfterRedemption.pipe(Effect.flatMap(Fiber.join)));
        assert.strictEqual((yield* provider.getSnapshot).usageLimits?.windows[0]?.usedPercent, 0);
        assert.strictEqual(yield* Ref.get(invalidations), 2);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect("keeps the waiting usage refresh's claim when the running one is interrupted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const usageProbeStarted = yield* Deferred.make<void>();
        const statusProbeStarted = yield* Deferred.make<void>();
        const releaseStatusProbe = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(calls, (count) => count + 1);
            if (count === 2) {
              yield* Deferred.succeed(usageProbeStarted, undefined);
              return yield* Effect.never;
            }
            if (count === 3) {
              yield* Deferred.succeed(statusProbeStarted, undefined);
              yield* Deferred.await(releaseStatusProbe);
            }
            return {
              ...refreshedSnapshot,
              usageLimits: { checkedAt: refreshedSnapshot.checkedAt, windows: [] },
            } satisfies ServerProvider;
          }),
          refreshOnInterval: false,
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        const running = yield* provider.refreshUsage!.pipe(Effect.forkChild);
        yield* Deferred.await(usageProbeStarted);
        const status = yield* provider.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        const waiting = yield* provider.refreshUsage!.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Fiber.interrupt(running);
        yield* Deferred.await(statusProbeStarted);
        const extra = yield* provider.refreshUsage!.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseStatusProbe, undefined);
        yield* Fiber.join(status);
        yield* Fiber.join(waiting);
        yield* Fiber.join(extra);
        assert.strictEqual(yield* Ref.get(calls), 4);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
  it.effect(
    "runs the initial provider check in the background and streams the refreshed snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.flatMap(() => Deferred.await(releaseCheck)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          const initial = yield* provider.getSnapshot;
          assert.deepStrictEqual(initial, initialSnapshot);
          assert.strictEqual(yield* provider.isAwaitingFirstCheck!, true);

          const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          yield* Deferred.succeed(releaseCheck, undefined);

          const updates = Array.from(yield* Fiber.join(updatesFiber));
          const latest = yield* provider.getSnapshot;

          assert.deepStrictEqual(updates, [refreshedSnapshot]);
          assert.deepStrictEqual(latest, refreshedSnapshot);
          assert.strictEqual(yield* provider.isAwaitingFirstCheck!, false);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("holds the first provider check until server startup finishes", () =>
    Effect.gen(function* () {
      const serverReady = yield* Deferred.make<void>();
      const checkStarted = yield* Deferred.make<void>();
      const checkCalls = yield* Ref.make(0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(checkStarted, undefined)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          yield* TestClock.adjust("10 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 0);
          assert.deepStrictEqual(yield* provider.getSnapshot, initialSnapshot);
          assert.isTrue(yield* provider.isAwaitingFirstCheck!);

          yield* Deferred.succeed(serverReady, undefined);
          yield* Deferred.await(checkStarted);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerProviderHost({
              runBackgroundWork: false,
              awaitServerReady: Deferred.await(serverReady),
            }),
            TestClock.layer(),
          ),
        ),
      );
    }),
  );

  it.effect("skips periodic provider refreshes without foreground provider-status demand", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: () => true,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: "1 second",
        });

        yield* Deferred.await(initialCheckDone);
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;

        assert.strictEqual(yield* Ref.get(checkCalls), 1);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(layerProviderHost({ runBackgroundWork: false }), TestClock.layer()),
      ),
    ),
  );

  it.effect("re-checks an unusable snapshot without provider-status demand, backing off", () =>
    Effect.gen(function* () {
      const demandChecks = yield* Queue.unbounded<void>();
      const healthyTicks = yield* Queue.unbounded<void>();
      const checkTimes = yield* Queue.unbounded<number>();
      const missingSnapshot = { ...refreshedSnapshot, installed: false, status: "error" as const };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            // Like OpenCode, skips healthy snapshots before asking for demand.
            refreshOnInterval: (snapshot) => {
              if (snapshot.status === "ready") Queue.offerUnsafe(healthyTicks, undefined);
              return snapshot.status !== "ready";
            },
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            // Missing, then installed from 7s, then missing again from 10s.
            checkProvider: Clock.currentTimeMillis.pipe(
              Effect.tap((nowMs) => Queue.offer(checkTimes, nowMs)),
              Effect.map((nowMs) =>
                nowMs >= 7_000 && nowMs < 10_000 ? refreshedSnapshot : missingSnapshot,
              ),
            ),
            refreshInterval: "1 second",
          });

          for (let second = 1; second <= 16; second++) {
            yield* TestClock.adjust("1 second");
            if (second >= 8 && second <= 10) {
              yield* Queue.take(healthyTicks);
            } else {
              // Each tick asks for generic and per-instance demand before deciding.
              yield* Queue.take(demandChecks);
              yield* Queue.take(demandChecks);
            }
            if (second === 10) yield* provider.refresh;
          }
          // The recovery at 7s restarts the backoff for the failure at 10s.
          assert.deepStrictEqual(
            Array.from(yield* Queue.takeAll(checkTimes)),
            [0, 1_000, 3_000, 7_000, 10_000, 11_000, 13_000],
          );
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerProviderHost({
              runBackgroundWork: Queue.offer(demandChecks, undefined).pipe(Effect.as(false)),
            }),
            TestClock.layer(),
          ),
        ),
      );
    }),
  );

  it.effect("stops periodic recovery checks once the snapshot is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const failedSnapshot = { ...refreshedSnapshot, status: "error" as const };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: (snapshot) => snapshot.status === "error",
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseInitialCheck).pipe(
            Effect.andThen(Ref.updateAndGet(checkCalls, (count) => count + 1)),
            Effect.map((count) => (count === 1 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "1 second",
        });
        const updates = yield* provider.streamChanges.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* TestClock.adjust("1 second");

        assert.deepStrictEqual(Array.from(yield* Fiber.join(updates)), [
          failedSnapshot,
          refreshedSnapshot,
        ]);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("keeps full interval checks for a usage probe that has not opted into recovery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const usageChecks = yield* Ref.make(0);
        const usageFailed: ServerProvider = {
          ...refreshedSnapshot,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          usageLimits: {
            checkedAt: refreshedSnapshot.checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(Effect.as(usageFailed)),
          checkUsageLimits: Ref.update(usageChecks, (count) => count + 1).pipe(
            Effect.as(usageFailed.usageLimits),
          ),
          refreshInterval: "1 second",
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
        assert.strictEqual(yield* Ref.get(usageChecks), 0);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("rechecks a ready provider after one failed periodic check before publishing it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const failedSnapshot: ServerProvider = {
          ...refreshedSnapshot,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex app-server provider probe failed: workspace routing discovery timed out.",
        };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.map((count) => (count === 2 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
        });
        yield* Deferred.await(initialCheckDone);
        const published = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
        yield* provider.streamChanges.pipe(
          Stream.runForEach((snapshot) => Ref.update(published, (all) => [...all, snapshot])),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("1 minute");

        assert.strictEqual((yield* provider.getSnapshot).status, "ready");
        assert.deepStrictEqual(
          (yield* Ref.get(published)).filter((snapshot) => snapshot.status === "error"),
          [],
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("retries a failed first check after 30 seconds when the provider asks for it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const failedSnapshot: ServerProvider = {
          ...refreshedSnapshot,
          status: "error",
          auth: { status: "unknown" },
          message: "Cursor SDK catalog request failed.",
        };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.map((count) => (count <= 2 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
          retryCheckSoon: (snapshot) => snapshot.status === "error",
        });
        yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
        assert.strictEqual((yield* provider.getSnapshot).status, "error");
        yield* Effect.yieldNow;

        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
        assert.strictEqual((yield* provider.getSnapshot).status, "error");

        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        assert.strictEqual((yield* provider.getSnapshot).status, "ready");

        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("reruns the provider check when streamed settings change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<TestSettings>({ enabled: true });
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const releaseSettingsCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Ref.get(settingsRef),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : Deferred.await(releaseSettingsCheck).pipe(Effect.as(refreshedSnapshotSecond)),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* Ref.set(settingsRef, { enabled: false });
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.succeed(releaseSettingsCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(latest, refreshedSnapshotSecond);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps consuming settings changes after a provider check fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const thirdCheckStarted = yield* Deferred.make<void>();
        const releaseRecoveredCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : count === 2
                  ? Effect.fail(
                      new ServerSettingsError({
                        settingsPath: "/t3/userdata/settings.json",
                        operation: "read-file",
                      }),
                    )
                  : Deferred.succeed(thirdCheckStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseRecoveredCheck)),
                      Effect.as(refreshedSnapshotSecond),
                    ),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);

        // The first change fails its provider check; the failed application never
        // advances the stored settings, so the same change still differs next time.
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checkCalls), 2);

        // The subscription must survive that failure and retry on the next change;
        // on main the dead consumer never starts the third check and this times out.
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.await(thirdCheckStarted);
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        yield* Deferred.succeed(releaseRecoveredCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(yield* provider.getSnapshot, refreshedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "rechecks an auth failure when settings are applied, even if this provider's did not change",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const settingsChanges = yield* PubSub.unbounded<
            TestSettings & { readonly revision: number }
          >();
          const checkCalls = yield* Ref.make(0);
          const seenRevisions: Array<number> = [];
          const releaseInitialCheck = yield* Deferred.make<void>();
          const markerApplied = yield* Deferred.make<void>();
          const unauthenticatedSnapshot: ServerProvider = {
            ...refreshedSnapshot,
            status: "error",
            auth: { status: "unauthenticated" },
            message: "Codex CLI is not authenticated. Run `codex login` and try again.",
          };
          const provider = yield* makeManagedServerProvider<
            TestSettings & { readonly revision: number }
          >({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true, revision: 0 }),
            streamSettings: Stream.fromPubSub(settingsChanges),
            haveSettingsChanged: (previous, next) => {
              seenRevisions.push(next.revision);
              if (next.revision === 2) Deferred.doneUnsafe(markerApplied, Effect.void);
              return previous.enabled !== next.enabled;
            },
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            // The credential is fixed (e.g. `codex login`) after the first, failed probe.
            checkProvider: Deferred.await(releaseInitialCheck).pipe(
              Effect.andThen(Ref.updateAndGet(checkCalls, (count) => count + 1)),
              Effect.map((count) => (count === 1 ? unauthenticatedSnapshot : refreshedSnapshot)),
            ),
            refreshInterval: "1 hour",
          });
          const initialProbe = yield* provider.streamChanges.pipe(
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseInitialCheck, undefined);
          yield* Fiber.join(initialProbe);
          assert.deepStrictEqual(yield* provider.getSnapshot, unauthenticatedSnapshot);

          // A settings apply that does not touch this provider's settings, then a marker:
          // the consumer is sequential, so the first apply has finished once the marker is seen.
          yield* PubSub.publish(settingsChanges, { enabled: true, revision: 1 });
          yield* PubSub.publish(settingsChanges, { enabled: true, revision: 2 });
          yield* Deferred.await(markerApplied);

          assert.deepStrictEqual(seenRevisions, [1, 2]);
          assert.isAtLeast(yield* Ref.get(checkCalls), 2);
          assert.deepStrictEqual((yield* provider.getSnapshot).auth, refreshedSnapshot.auth);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("streams supplemental snapshot updates after the base provider check completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
          enrichSnapshot: ({ publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() => publishSnapshot(enrichedSnapshot)),
            ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseCheck, undefined);

        yield* Deferred.succeed(releaseEnrichment, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, enrichedSnapshot]);
        assert.deepStrictEqual(latest, enrichedSnapshot);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps a known update through a recheck of the same installed version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const advisory = (currentVersion: string, latestVersion: string | null) => ({
          status: latestVersion === null ? ("unknown" as const) : ("behind_latest" as const),
          currentVersion,
          latestVersion,
          updateCommand: maintenanceCapabilities.update.command,
          canUpdate: true,
          checkedAt: null,
          message: null,
        });
        const installedVersion = yield* Ref.make("1.0.0");
        const enrichments =
          yield* Queue.unbounded<(snapshot: ServerProvider) => Effect.Effect<void>>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          // Like a real probe, this reports the installed version but not the latest one.
          checkProvider: Ref.get(installedVersion).pipe(
            Effect.map((version) => ({
              ...refreshedSnapshot,
              version,
              versionAdvisory: advisory(version, null),
            })),
          ),
          enrichSnapshot: ({ publishSnapshot }) => Queue.offer(enrichments, publishSnapshot),
          refreshInterval: "1 hour",
        });
        const publishFirstEnrichment = yield* Queue.take(enrichments);
        yield* publishFirstEnrichment({
          ...refreshedSnapshot,
          version: "1.0.0",
          versionAdvisory: advisory("1.0.0", "2.0.0"),
        });

        const rechecked = yield* provider.refresh;
        assert.deepStrictEqual(rechecked.versionAdvisory, advisory("1.0.0", "2.0.0"));

        yield* Ref.set(installedVersion, "2.0.0");
        const updated = yield* provider.refresh;
        assert.deepStrictEqual(updated.versionAdvisory, advisory("2.0.0", null));
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("ignores stale enrichment callbacks after a newer refresh advances generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const publishCallbacks: Array<(snapshot: ServerProvider) => Effect.Effect<void>> = [];
        const refreshCount = yield* Ref.make(0);
        const firstCallbackReady = yield* Deferred.make<void>();
        const secondCallbackReady = yield* Deferred.make<void>();
        const allowFirstRefresh = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(allowFirstRefresh).pipe(Effect.as(refreshedSnapshot))
                : Effect.succeed(refreshedSnapshotSecond),
            ),
          ),
          enrichSnapshot: ({ publishSnapshot }) =>
            Effect.gen(function* () {
              publishCallbacks.push(publishSnapshot);
              if (publishCallbacks.length === 1) {
                yield* Deferred.succeed(firstCallbackReady, undefined).pipe(Effect.ignore);
              } else if (publishCallbacks.length === 2) {
                yield* Deferred.succeed(secondCallbackReady, undefined).pipe(Effect.ignore);
              }
            }),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(allowFirstRefresh, undefined);
        yield* Deferred.await(firstCallbackReady);

        yield* provider.refresh;
        yield* Deferred.await(secondCallbackReady);

        yield* publishCallbacks[0]!(enrichedSnapshot);
        yield* publishCallbacks[1]!(enrichedSnapshotSecond);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [
          refreshedSnapshot,
          refreshedSnapshotSecond,
          enrichedSnapshotSecond,
        ]);
        assert.deepStrictEqual(latest, enrichedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("applies runtime usage updates onto the published snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed({
            ...refreshedSnapshot,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [
                { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 20,
                  resetsAt: "2026-04-17T00:00:00.000Z",
                },
              ],
            },
          } satisfies ServerProvider),
          refreshInterval: "1 hour",
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* (yield* provider.bindUsageLimits)({
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 25 }],
          authLabel: "tier-1",
        });
        yield* (yield* provider.bindUsageLimits)({
          checkedAt: "2026-04-10T00:06:00.000Z",
          windows: [],
          authLabel: "tier-2",
        });

        const [update] = Array.from(yield* Fiber.join(updatesFiber));
        assert.strictEqual(update?.auth.label, "tier-1");
        assert.deepStrictEqual(update?.usageLimits, {
          checkedAt: "2026-04-10T00:05:00.000Z",
          accountReadAt: "2026-04-10T00:00:01.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 10,
              observedAt: "2026-04-10T00:00:01.000Z",
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 25,
              resetsAt: "2026-04-17T00:00:00.000Z",
              observedAt: "2026-04-10T00:05:00.000Z",
            },
          ],
        });
        assert.deepStrictEqual(yield* provider.getSnapshot, update);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect.each([
    { name: "a live plan", clearPlan: false },
    { name: "a cleared plan", clearPlan: true },
  ])("keeps $name and usage across a failed probe and stale enrichment", ({ clearPlan }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const refreshCount = yield* Ref.make(0);
        const probedLimits = {
          checkedAt: "2026-04-10T00:00:01.000Z",
          windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 10 }],
        } as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? {
                    ...refreshedSnapshot,
                    auth: { ...refreshedSnapshot.auth, workspaceId: "ws-a", label: "tier-1" },
                    usageLimits: probedLimits,
                  }
                : {
                    ...refreshedSnapshotSecond,
                    ...(count === 3
                      ? { auth: { ...refreshedSnapshotSecond.auth, workspaceId: "ws-b" } }
                      : {}),
                    usageLimits: {
                      checkedAt: "2026-04-10T00:00:03.000Z",
                      windows: [],
                      unavailable: { reason: "probeFailed" },
                    },
                  },
            ),
          ),
          enrichSnapshot: ({ snapshot, publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() =>
                publishSnapshot({
                  ...enrichedSnapshot,
                  ...snapshot,
                  models: enrichedSnapshot.models,
                }),
              ),
            ),
          refreshInterval: "1 hour",
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const liveWindow = {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 60,
          observedAt: "2026-04-10T00:00:02.000Z",
        } as const;
        yield* (yield* provider.bindUsageLimits)({
          checkedAt: "2026-04-10T00:00:02.000Z",
          authLabel: "tier-2",
          windows: [liveWindow],
        });

        if (clearPlan) {
          yield* (yield* provider.bindUsageLimits)({
            checkedAt: "2026-04-10T00:00:02.000Z",
            complete: true,
            windows: [liveWindow],
          });
        }

        yield* Deferred.succeed(releaseEnrichment, undefined);
        const enriched = yield* Stream.take(provider.streamChanges, 1).pipe(
          Stream.runCollect,
          Effect.map((chunk) => Array.from(chunk)[0]!),
        );
        assert.deepStrictEqual(enriched.models, enrichedSnapshot.models);
        assert.deepStrictEqual(enriched.usageLimits?.windows, [liveWindow]);
        assert.strictEqual(enriched.auth.label, clearPlan ? undefined : "tier-2");

        const refreshed = yield* provider.refresh;
        assert.strictEqual(refreshed.message, refreshedSnapshotSecond.message);
        assert.deepStrictEqual(refreshed.usageLimits?.windows, [liveWindow]);
        assert.strictEqual(refreshed.auth.workspaceId, "ws-a");
        assert.strictEqual(refreshed.auth.label, clearPlan ? undefined : "tier-2");

        const switched = yield* provider.refresh;
        assert.strictEqual(switched.auth.workspaceId, "ws-b");
        assert.strictEqual(switched.usageLimits?.unavailable?.reason, "probeFailed");
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect.each([
    { name: "an empty reading", hasUsage: true, clearPlan: false },
    { name: "no reading", hasUsage: false, clearPlan: false },
    { name: "an empty reading after clearing the plan", hasUsage: true, clearPlan: true },
    { name: "no reading after clearing the plan", hasUsage: false, clearPlan: true },
  ])("keeps the live plan and limits after $name", ({ hasUsage, clearPlan }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const count = yield* Ref.make(0);
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            if ((yield* Ref.updateAndGet(count, (n) => n + 1)) > 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return {
              ...refreshedSnapshot,
              auth: { status: "authenticated", label: "tier-1" },
              ...(hasUsage
                ? { usageLimits: { checkedAt: refreshedSnapshot.checkedAt, windows: [] } }
                : {}),
            } satisfies ServerProvider;
          }),
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
        const refresh = yield* provider.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* (yield* provider.bindUsageLimits)({
          checkedAt: "2026-04-10T00:00:04.000Z",
          authLabel: "tier-2",
          complete: true,
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 70 }],
        });
        if (clearPlan) {
          yield* (yield* provider.bindUsageLimits)({
            checkedAt: "2026-04-10T00:00:04.000Z",
            complete: true,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 70 }],
          });
        }
        yield* Deferred.succeed(release, undefined);
        const refreshed = yield* Fiber.join(refresh);
        assert.strictEqual(refreshed.auth.label, clearPlan ? undefined : "tier-2");
        assert.strictEqual(refreshed.usageLimits?.windows[0]?.usedPercent, 70);
        assert.strictEqual(refreshed.usageLimits?.unavailable, undefined);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("drops an earlier plan override after a complete reading without a label", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const usageLimits = {
          checkedAt: "2026-04-10T00:00:04.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 70 }],
        } as const;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed({ ...refreshedSnapshot, usageLimits }),
          refreshOnInterval: false,
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
        yield* (yield* provider.bindUsageLimits)({
          ...usageLimits,
          complete: true,
          authLabel: "tier-2",
        });
        assert.strictEqual((yield* provider.refresh).auth.label, "tier-2");

        yield* (yield* provider.bindUsageLimits)({ ...usageLimits, complete: true });
        assert.strictEqual((yield* provider.getSnapshot).auth.label, undefined);
        const refreshed = yield* provider.refresh;
        assert.strictEqual(refreshed.auth.label, undefined);
        assert.deepStrictEqual(refreshed.usageLimits, {
          ...usageLimits,
          windows: usageLimits.windows.map((window) => ({
            ...window,
            observedAt: usageLimits.checkedAt,
          })),
        });
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps sparse usage unavailable after probe failure until a full probe recovers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failedLimits = {
          checkedAt: "2026-04-10T00:00:01.000Z",
          windows: [],
          unavailable: { reason: "probeFailed", message: "Usage probe timed out." },
        } as const;
        const probeSnapshot = yield* Ref.make<ServerProvider>({
          ...refreshedSnapshot,
          usageLimits: failedLimits,
        });
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.get(probeSnapshot),
          refreshOnInterval: false,
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const weekly = {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
        } as const;
        yield* (yield* provider.bindUsageLimits)({
          checkedAt: "2026-04-10T00:00:02.000Z",
          windows: [weekly],
        });
        const partial = yield* provider.getSnapshot;
        assert.deepStrictEqual(partial.usageLimits, {
          checkedAt: "2026-04-10T00:00:02.000Z",
          windows: [{ ...weekly, observedAt: "2026-04-10T00:00:02.000Z" }],
          unavailable: failedLimits.unavailable,
        });
        yield* (yield* provider.bindUsageLimits)({
          checkedAt: "2026-04-10T00:00:03.000Z",
          windows: [{ ...weekly }],
        });
        assert.strictEqual(yield* provider.getSnapshot, partial);
        assert.deepStrictEqual((yield* provider.refresh).usageLimits, partial.usageLimits);

        const completeLimits = {
          checkedAt: "2026-04-10T00:00:04.000Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
            { ...weekly, usedPercent: 25 },
          ],
        } as const;
        yield* Ref.set(probeSnapshot, { ...refreshedSnapshot, usageLimits: completeLimits });
        assert.deepStrictEqual((yield* provider.refresh).usageLimits, {
          ...completeLimits,
          windows: completeLimits.windows.map((window) => ({
            ...window,
            observedAt: completeLimits.checkedAt,
          })),
        });
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  describe("readUsageAfterStatus", () => {
    const usage = makeUsageLimits({
      checkedAt: "2026-04-10T00:00:02.000Z",
      windows: [{ id: "totalPercentUsed", kind: "monthly", label: "Total", usedPercent: 12 }],
    });

    it.effect("publishes the status before the usage read answers, then adds the usage", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const releaseUsage = yield* Deferred.make<void>();
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
            readUsageAfterStatus: Deferred.await(releaseUsage).pipe(Effect.as(usage)),
            refreshInterval: "1 hour",
          });
          const seen = yield* Queue.unbounded<ServerProvider>();
          const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
            Stream.tap((update) => Queue.offer(seen, update)),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseCheck, undefined);

          yield* Queue.take(seen);
          assert.deepStrictEqual((yield* provider.getSnapshot).usageLimits, undefined);
          yield* Deferred.succeed(releaseUsage, undefined);

          const updates = Array.from(yield* Fiber.join(updatesFiber));
          assert.deepStrictEqual(
            updates.map((update) => update.usageLimits?.windows.map((w) => w.usedPercent)),
            [undefined, [12]],
          );
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
    );

    it.effect("refreshUsage returns only after the usage read landed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed(refreshedSnapshot),
            readUsageAfterStatus: Effect.succeed(usage),
            refreshInterval: "1 hour",
          });

          yield* provider.refreshUsage!;

          assert.deepStrictEqual(
            (yield* provider.getSnapshot).usageLimits?.windows.map((w) => w.usedPercent),
            [12],
          );
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
    );
  });

  it.effect(
    "refreshUsage uses checkUsageLimits directly without probing provider or maintenance",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const providerChecks = yield* Ref.make(0);
          const usageChecks = yield* Ref.make(0);
          const updatedLimits = {
            checkedAt: "2026-04-10T00:05:00.000Z",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 42 }],
          } as const;
          const switchedFailure = {
            checkedAt: "2026-04-10T00:06:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" as const },
          };
          const probeResults = yield* Ref.make<
            ReadonlyArray<{
              readonly usageLimits: ServerProvider["usageLimits"];
              readonly auth: { readonly email: string; readonly label?: string };
            }>
          >([
            { usageLimits: updatedLimits, auth: { email: "a@example.com", label: "Pro" } },
            { usageLimits: switchedFailure, auth: { email: "b@example.com" } },
          ]);
          const staleEnrichment = yield* Deferred.make<() => Effect.Effect<void>>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.die("usage refresh must not resolve maintenance"),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(providerChecks, (count) => count + 1).pipe(
              Effect.as({
                ...refreshedSnapshot,
                auth: { status: "authenticated", email: "a@example.com", label: "Plus" },
                usageLimits: {
                  checkedAt: "2026-04-10T00:00:01.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported" },
                },
              }),
            ),
            checkUsageLimits: Ref.update(usageChecks, (count) => count + 1).pipe(
              Effect.andThen(Ref.modify(probeResults, ([head, ...rest]) => [head, rest] as const)),
            ),
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Deferred.succeed(staleEnrichment, () => publishSnapshot(snapshot)),
            refreshOnInterval: false,
          });
          yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
          yield* provider.refreshUsage!;
          assert.strictEqual(yield* Ref.get(providerChecks), 1);
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
          const sameAccount = yield* provider.getSnapshot;
          assert.deepStrictEqual(sameAccount.usageLimits, {
            ...updatedLimits,
            windows: updatedLimits.windows.map((window) => ({
              ...window,
              observedAt: updatedLimits.checkedAt,
            })),
          });
          assert.strictEqual(sameAccount.auth.label, "Pro");
          yield* provider.refreshUsage!;
          const switched = yield* provider.getSnapshot;
          assert.strictEqual(switched.auth.email, "b@example.com");
          assert.deepStrictEqual(switched.usageLimits, switchedFailure);
          yield* (yield* Deferred.await(staleEnrichment))();
          assert.strictEqual((yield* provider.getSnapshot).auth.email, "b@example.com");
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );
});
