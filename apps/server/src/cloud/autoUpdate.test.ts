import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateTarget } from "@t3tools/contracts/resourceTelemetry";
import type { OrchestrationV2RestartHold } from "@t3tools/contracts/orchestrationV2";
import {
  ServerSelfUpdateError,
  type ServerPreInstallFailureCode,
  type ServerSelfUpdateOutcome,
} from "@t3tools/contracts/serverUpdate";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import {
  ProviderRuntimeRecoveryError,
  ProviderRuntimeRecoveryService,
} from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as Settings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AutoUpdate from "./autoUpdate.ts";
import * as MachineReboot from "./machineReboot.ts";
import * as ReleaseIndex from "./releaseIndex.ts";
import * as MachineRestartHold from "./machineRestartHold.ts";
import { DESKTOP_TEST_SECRET, serveDesktopBackend } from "./machineRestartHold.testkit.ts";
import { UpdateDrain } from "./updateDrain.ts";
import * as UpdateReceipts from "./updateReceipts.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  decodeServiceLauncherParentMessage,
  SERVICE_LAUNCHER_PROTOCOL,
} from "./serviceProtocol.ts";
import {
  checkDatabaseBackupPrecondition,
  readDatabaseBackupCondition,
} from "../serviceLauncher.ts";

const NEWER = "999.0.0";
const NEWEST_AFTER = "999.0.1";
/** Two days before the test clock starts, so before its latest install time. */
const LONG_PUBLISHED = -86_400_000 * 2;

const isoTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** A release as GitHub's index lists it, with the time each of its files was attached. */
const indexedRelease = (version: string, assets: Readonly<Record<string, number>>) => ({
  id: 100 + Number(version.split(".").at(-1)),
  tag_name: `v${version}`,
  draft: false,
  published_at: isoTime(LONG_PUBLISHED),
  assets: Object.entries(assets).map(([name, attachedAt], index) => ({
    id: index + 1,
    name,
    created_at: isoTime(attachedAt),
    digest: `sha256:${"a".repeat(64)}`,
  })),
});

describe("automatic update eligibility in America/New_York", () => {
  it.effect.each([
    ["before the local time", "03:00", "2026-11-18T07:59:59Z", "2026-11-18T07:00:00Z", false],
    ["at the local time", "03:00", "2026-11-18T08:00:00Z", "2026-11-18T08:00:00Z", true],
    ["after the local time", "03:00", "2026-11-18T08:30:00Z", "2026-11-18T07:30:00Z", true],
    ["offline at the local time", "03:00", "2026-11-18T22:00:00Z", "2026-11-18T07:30:00Z", true],
    [
      "only releases after the local time",
      "03:00",
      "2026-11-18T10:00:00Z",
      "2026-11-18T08:00:01Z",
      false,
    ],
    [
      "before the shifted spring time",
      "02:30",
      "2026-03-08T07:20:00Z",
      "2026-03-08T07:10:00Z",
      false,
    ],
    ["at the shifted spring time", "02:30", "2026-03-08T07:30:00Z", "2026-03-08T07:25:00Z", true],
    [
      "at the first autumn occurrence",
      "01:30",
      "2026-11-01T05:30:00Z",
      "2026-11-01T05:29:00Z",
      true,
    ],
    [
      "before the second autumn occurrence",
      "01:30",
      "2026-11-01T06:29:00Z",
      "2026-11-01T06:00:00Z",
      false,
    ],
    [
      "at the second autumn occurrence",
      "01:30",
      "2026-11-01T06:30:00Z",
      "2026-11-01T06:00:00Z",
      true,
    ],
    ["before midnight", "00:00", "2026-11-18T04:59:59Z", "2026-11-18T04:59:00Z", false],
    ["at midnight", "00:00", "2026-11-18T05:00:00Z", "2026-11-18T04:59:00Z", true],
    [
      "before today's slot with yesterday's update due",
      "03:00",
      "2026-11-18T05:01:00Z",
      "2026-11-17T08:00:00Z",
      true,
    ],
  ] as const)("%s", ([_name, time, checked, published, due]) =>
    Effect.gen(function* () {
      const now = DateTime.makeZonedUnsafe(checked, { timeZone: "America/New_York" });
      const releases = Stream.make(
        { version: "1.2.0", publishedAtMillis: Date.parse(checked) },
        { version: "1.1.0", publishedAtMillis: Date.parse(published) },
        { version: "1.0.0", publishedAtMillis: Date.parse("2025-12-01T00:00:00Z") },
      );
      const target = yield* AutoUpdate.automaticUpdateTarget(releases, "1.0.0", now, time);
      expect(Option.getOrUndefined(target)?.newest).toBe(due ? "1.2.0" : undefined);
    }),
  );
});

describe("automatic update eligibility across clock changes that cross a day", () => {
  it.effect.each([
    // Nuuk springs forward at 23:00 on 28 March, so that day's 23:30 reads as 00:30 on the 29th.
    [
      "a skipped time moved past midnight, before it",
      "America/Nuuk",
      "23:30",
      "2026-03-29T01:10:00Z",
      "2026-03-29T01:05:00Z",
      false,
    ],
    [
      "a skipped time moved past midnight, once it came",
      "America/Nuuk",
      "23:30",
      "2026-03-29T01:40:00Z",
      "2026-03-29T01:05:00Z",
      true,
    ],
    // Kwajalein turned its clocks back 23 hours on 1 October 1969: 30 September came twice.
    [
      "a repeated day, before its second 03:00",
      "Pacific/Kwajalein",
      "03:00",
      "1969-09-30T14:00:00Z",
      "1969-09-29T17:00:00Z",
      false,
    ],
    [
      "a repeated day, after its second 03:00",
      "Pacific/Kwajalein",
      "03:00",
      "1969-09-30T16:30:00Z",
      "1969-09-29T17:00:00Z",
      true,
    ],
  ] as const)("%s", ([_name, timeZone, time, checked, published, due]) =>
    Effect.gen(function* () {
      const now = DateTime.makeZonedUnsafe(checked, { timeZone });
      const releases = Stream.make(
        { version: "1.1.0", publishedAtMillis: Date.parse(published) },
        { version: "1.0.0", publishedAtMillis: Date.parse("1969-01-01T00:00:00Z") },
      );
      const target = yield* AutoUpdate.automaticUpdateTarget(releases, "1.0.0", now, time);
      expect(Option.getOrUndefined(target)?.due).toBe(due ? "1.1.0" : undefined);
    }),
  );
});

describe("automatic update target", () => {
  const now = DateTime.makeZonedUnsafe("2026-11-18T12:00:00Z", { timeZone: "America/New_York" });
  const beforeCutoff = Date.parse("2026-11-18T07:00:00Z");
  const afterCutoff = Date.parse("2026-11-18T09:00:00Z");

  it.effect("reads past an older release listed above newer ones, up to the running release", () =>
    Effect.gen(function* () {
      const releases = Stream.make(
        { version: "1.4.0", publishedAtMillis: afterCutoff },
        { version: "0.9.9", publishedAtMillis: beforeCutoff },
        { version: "1.2.0", publishedAtMillis: beforeCutoff },
        { version: "1.3.0", publishedAtMillis: beforeCutoff },
        { version: "1.0.0", publishedAtMillis: beforeCutoff },
      ).pipe(Stream.concat(Stream.fail("read past the running release")));
      const target = yield* AutoUpdate.automaticUpdateTarget(releases, "1.0.0", now, "03:00");
      expect(Option.getOrUndefined(target)).toEqual({ newest: "1.4.0", due: "1.3.0" });
    }),
  );

  it.effect("has nothing due while every newer release came after the install time", () =>
    Effect.gen(function* () {
      const releases = Stream.make(
        { version: "1.1.0", publishedAtMillis: afterCutoff },
        { version: "1.0.0", publishedAtMillis: beforeCutoff },
        { version: "0.9.0", publishedAtMillis: beforeCutoff },
      );
      const target = yield* AutoUpdate.automaticUpdateTarget(releases, "1.0.0", now, "03:00");
      expect(Option.isNone(target)).toBe(true);
    }),
  );
});

const answering = [{ threadId: ThreadId.make("thread-2"), threadTitle: "Answering" }];

/** Runs `effect` and gives each "Automatic update" line it logged, as `[message, fields]`. */
const updateLines = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const lines: Array<ReadonlyArray<unknown>> = [];
  return effect.pipe(
    Effect.provide(
      Logger.layer([
        Logger.make(({ message }) => {
          if (Array.isArray(message) && String(message[0]).startsWith("Automatic update")) {
            lines.push(message);
          }
        }),
      ]),
    ),
    Effect.as(lines),
  );
};

const work = (id: string): OrchestrationV2RestartHold["work"][number] => ({
  threadId: ThreadId.make("thread-1"),
  threadTitle: "Coordinator",
  kind: "subagent",
  label: `Review ${id}`,
  id,
});

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly hold?: OrchestrationV2RestartHold["work"];
  readonly settledOutcome?: ServerSelfUpdateOutcome;
  readonly desktop?: boolean;
  readonly answering?: boolean;
  readonly failUpdates?: boolean;
  readonly notAppliedDesktopVersion?: string;
  /** The hold of another backend the desktop app runs beside this primary. */
  readonly otherBackend?: OrchestrationV2RestartHold;
  /** The hold kept after an accepted handoff cannot start. */
  readonly failBackgroundDrain?: boolean;
  /** The OS asks for a reboot, and the helper to do it is installed. */
  readonly rebootRequired?: boolean;
  /** A managed policy turned updates off. */
  readonly updatesOff?: boolean;
  /** GitHub's answer for the first page of the release index, in place of `newest` and `undue`. */
  readonly releaseIndex?: ReadonlyArray<unknown>;
  readonly desktopTarget?: DesktopUpdateTarget;
  readonly platform?: NodeJS.Platform;
  readonly kernelRelease?: string;
  readonly realReceipts?: boolean;
  readonly failRecordHold?: boolean;
  readonly preInstallFailure?: {
    readonly code: ServerPreInstallFailureCode;
    readonly reason: string;
    readonly neededFreeBytes?: number;
  };
  readonly activateFailure?: {
    readonly code: ServerPreInstallFailureCode;
    readonly reason: string;
    readonly neededFreeBytes?: number;
  };
  readonly initialCondition?: {
    readonly build?: string;
    readonly dbSizeBytes?: number | null;
    readonly freeBytes?: number | null;
  };
}

const makeHarness = Effect.fn("test.make_auto_update_harness")(function* (
  options: HarnessOptions = {},
) {
  const indexed = yield* Ref.make(options.releaseIndex);
  const releaseIndexClient = HttpClient.make((request, url) =>
    Ref.get(indexed).pipe(
      Effect.map((releases) =>
        HttpClientResponse.fromWeb(
          request,
          Response.json(url.searchParams.get("page") === "1" ? releases : []),
        ),
      ),
    ),
  );
  const events: Array<string> = [];
  const prepareEvents: Array<{ readonly version: string; readonly draining: boolean }> = [];
  const desktopAssets: string[] = [];
  const newest = yield* Ref.make(NEWER);
  // A release published after the install time, listed above the newest due one.
  const undue = yield* Ref.make<string | undefined>(undefined);
  const lookups = yield* Ref.make(0);
  // Runs inside each release lookup.
  const duringLookup = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const failRead = yield* Ref.make(false);
  const failLookup = yield* Ref.make(false);
  const failUpdates = yield* Ref.make(options.failUpdates ?? false);
  const failRecordHold = yield* Ref.make(options.failRecordHold ?? false);
  const preInstallFailure = yield* Ref.make(options.preInstallFailure);
  const activateFailure = yield* Ref.make(options.activateFailure);
  const holdReceiptWrites = yield* Ref.make(0);
  const condition = yield* Ref.make<{
    readonly build: string;
    readonly dbSizeBytes: number | null;
    readonly freeBytes: number | null;
  }>({
    build: options.initialCondition?.build ?? "build-1",
    dbSizeBytes:
      options.initialCondition !== undefined && "dbSizeBytes" in options.initialCondition
        ? (options.initialCondition.dbSizeBytes ?? null)
        : 16 * 1024 ** 3,
    freeBytes:
      options.initialCondition !== undefined && "freeBytes" in options.initialCondition
        ? (options.initialCondition.freeBytes ?? null)
        : 8 * 1024 ** 3,
  });
  const settings = yield* Ref.make({
    ...DEFAULT_SERVER_SETTINGS,
    installUpdatesAutomatically: options.enabled ?? true,
  });
  // Like the settings service, a subscriber sees only changes made after it subscribed.
  const settingChanges = yield* PubSub.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
  const updateSettings = (
    change: (current: typeof DEFAULT_SERVER_SETTINGS) => typeof DEFAULT_SERVER_SETTINGS,
  ) =>
    Ref.updateAndGet(settings, change).pipe(
      Effect.flatMap((next) => PubSub.publish(settingChanges, next)),
      Effect.asVoid,
    );
  // Each test gets its own drain: a hold kept past the handoff must not leak into the next test.
  const drain = yield* SubscriptionRef.make({ holders: 0, peopleHolders: 0, admitting: 0 });
  const hold = yield* SubscriptionRef.make<OrchestrationV2RestartHold>({
    work: options.hold ?? [],
    runningTurns: options.answering === true ? answering : [],
  });
  const holdSeen = yield* Deferred.make<void>();
  // One entry each time the update starts watching what chats hold.
  const watchStarts = yield* Queue.unbounded<void>();
  // Runs while the release is prepared, between the wait for idle and the handoff.
  const whilePreparing = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const handedOff = yield* Deferred.make<void>();
  // Whether the helper reboots; it answers only while every start is held.
  const rebooting = yield* Ref.make(true);
  const rebootRequest = yield* Ref.make<string | undefined>(undefined);
  const helperRan = yield* Ref.make<number | undefined>(undefined);
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const path = yield* Path.Path;
  const recordPath = path.join(baseDir, "runtime", "automatic-update.json");
  const serverConfig = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
  );
  const otherHold = yield* SubscriptionRef.make<OrchestrationV2RestartHold>(
    options.otherBackend ?? { work: [] },
  );
  const otherBackends =
    options.otherBackend === undefined
      ? []
      : [(yield* serveDesktopBackend(otherHold, baseDir)).endpoint];

  const dependencies = Layer.mergeAll(
    ServerConfig.layer({
      ...serverConfig,
      mode: options.desktop === true ? "desktop" : "web",
      desktopTelemetryControlFd: options.desktop === true ? 5 : undefined,
      desktopBootstrapSecret: DESKTOP_TEST_SECRET,
    }),
    Layer.succeed(
      ServiceLauncherClient.ServiceLauncherClient,
      ServiceLauncherClient.ServiceLauncherClient.of({
        managed: options.desktop !== true,
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        settledOutcome: options.settledOutcome,
        requestUpdate: () => Effect.die("the launcher is asked through the self-update service"),
        prepareTrial: () => Effect.undefined,
        reportPreparing: Effect.void,
      }),
    ),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Ref.get(settings),
      subscribeChanges: PubSub.subscribe(settingChanges).pipe(Effect.map(Stream.fromSubscription)),
    }),
    Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({
      notAppliedDesktopVersion: Effect.succeed(options.notAppliedDesktopVersion),
      desktopUpdateTarget: Effect.succeed(
        options.desktopTarget ??
          (options.platform === "win32" || options.kernelRelease?.includes("microsoft")
            ? { platform: "win32", arch: "x64", packageKind: "nsis" }
            : { platform: "darwin", arch: "arm64", packageKind: "zip" }),
      ),
      prepareDesktop: (release) =>
        Effect.gen(function* () {
          desktopAssets.push(release.assetName);
          prepareEvents.push({
            version: release.version,
            draining: (yield* SubscriptionRef.get(drain)).holders > 0,
          });
          return {
            activate: Effect.gen(function* () {
              events.push(`update ${release.version}`, `handoff ${release.version}`);
              yield* Deferred.succeed(handedOff, undefined);
              return { targetVersion: release.version, method: "desktop-app" as const };
            }),
          };
        }),
      prepare: (input) =>
        Effect.gen(function* () {
          const isDrainingNow = (yield* SubscriptionRef.get(drain)).holders > 0;
          prepareEvents.push({ version: input.targetVersion, draining: isDrainingNow });
          const preInstall = yield* Ref.get(preInstallFailure);
          if (preInstall !== undefined) {
            events.push(`update ${input.targetVersion}`);
            return yield* new ServerSelfUpdateError({
              reason: preInstall.reason,
              preInstallFailureCode: preInstall.code,
              ...(preInstall.neededFreeBytes === undefined
                ? {}
                : { neededFreeBytes: preInstall.neededFreeBytes }),
            });
          }
          if (yield* Ref.get(failUpdates)) {
            events.push(`update ${input.targetVersion}`);
            return yield* new ServerSelfUpdateError({
              reason: "Could not prepare the update.",
            });
          }
          return {
            targetVersion: input.targetVersion,
            runtimePath: `/tmp/t3-${input.targetVersion}`,
            migratesDatabase: false,
          };
        }),
      activatePrepared: (prepared, _reportProgress, _onHandoffAccepted, beforeHandoff) =>
        Effect.gen(function* () {
          events.push(`update ${prepared.targetVersion}`);
          if (yield* Ref.get(failUpdates)) {
            return yield* new ServerSelfUpdateError({
              reason: "Could not prepare the update.",
            });
          }
          yield* yield* Ref.get(whilePreparing);
          if (beforeHandoff !== undefined) yield* beforeHandoff();
          const lateFailure = yield* Ref.get(activateFailure);
          if (lateFailure !== undefined) {
            return yield* new ServerSelfUpdateError({
              reason: lateFailure.reason,
              preInstallFailureCode: lateFailure.code,
              ...(lateFailure.neededFreeBytes === undefined
                ? {}
                : { neededFreeBytes: lateFailure.neededFreeBytes }),
            });
          }
          events.push(`handoff ${prepared.targetVersion}`);
          yield* Deferred.succeed(handedOff, undefined);
          return { targetVersion: prepared.targetVersion, method: "boot-service", updateId: "u1" };
        }),
      update: (input, _reportProgress, _onHandoffAccepted, beforeHandoff) =>
        Effect.gen(function* () {
          events.push(`update ${input.targetVersion}`);
          if (yield* Ref.get(failUpdates)) {
            return yield* new ServerSelfUpdateError({
              reason: "Could not prepare the update.",
            });
          }
          yield* yield* Ref.get(whilePreparing);
          if (beforeHandoff !== undefined) yield* beforeHandoff();
          events.push(`handoff ${input.targetVersion}`);
          yield* Deferred.succeed(handedOff, undefined);
          return { targetVersion: input.targetVersion, method: "boot-service", updateId: "u1" };
        }),
    }),
    Layer.mock(ProviderRuntimeRecoveryService)({
      restartHold: Ref.get(failRead).pipe(
        Effect.flatMap((fail) =>
          fail
            ? Effect.fail(
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  cause: "unavailable",
                }),
              )
            : SubscriptionRef.get(hold),
        ),
      ),
      watchRestartHold: Stream.unwrap(
        Queue.offer(watchStarts, undefined).pipe(
          Effect.as(
            SubscriptionRef.changes(hold).pipe(
              Stream.tap(() => Deferred.succeed(holdSeen, undefined)),
            ),
          ),
        ),
      ),
    }),
    Layer.succeed(
      AutoUpdate.ServerReleaseLookup,
      AutoUpdate.ServerReleaseLookup.of({
        releases: (channel) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Ref.update(lookups, (count) => count + 1);
              yield* yield* Ref.get(duringLookup);
              if (yield* Ref.get(failLookup)) {
                return Stream.fail(new ReleaseIndex.ReleaseIndexError({ reason: "offline" }));
              }
              if (options.releaseIndex !== undefined) {
                return ReleaseIndex.publishedReleases(channel).pipe(
                  Stream.provideService(HttpClient.HttpClient, releaseIndexClient),
                );
              }
              const later = yield* Ref.get(undue);
              const now = yield* Clock.currentTimeMillis;
              const release = (version: string, publishedAtMillis: number) => ({
                version,
                releaseSeq: 100 + Number(version.split(".").at(-1)),
                publishedAtMillis,
                assets: ["arm64.zip", "x64.exe", "x86_64.AppImage"].map((file, index) => ({
                  id: index + 1,
                  name: `T3-Code-${version}-${file}`,
                  attachedAtMillis: publishedAtMillis,
                  digest: `sha256:${"a".repeat(64)}`,
                })),
              });
              return Stream.make(
                ...(later === undefined ? [] : [release(later, now + 1)]),
                release(yield* Ref.get(newest), LONG_PUBLISHED),
              );
            }),
          ),
      }),
    ),
    Layer.succeed(
      MachineReboot.MachineReboot,
      MachineReboot.MachineReboot.of({
        required: Effect.succeed(options.rebootRequired === true),
        rebootIfRequired: Effect.gen(function* () {
          const { holders, peopleHolders } = yield* SubscriptionRef.get(drain);
          events.push(holders > 0 && peopleHolders > 0 ? "reboot held" : "reboot unheld");
          yield* Ref.set(helperRan, yield* Clock.currentTimeMillis);
          return yield* Ref.get(rebooting);
        }),
        lastHelperRun: Ref.get(helperRan),
        rebootAfterUpdate: (targetVersion) =>
          options.rebootRequired === true
            ? Ref.set(rebootRequest, targetVersion)
            : Ref.set(rebootRequest, undefined),
        cancelRebootAfterUpdate: Ref.set(rebootRequest, undefined),
        rebootPending: Effect.succeed(false),
        rebootAfterInstall: () => Effect.undefined,
      }),
    ),
    ManagedPolicy.layerTest(
      options.updatesOff === true
        ? { schemaVersion: 1, organization: "Example Corp", limits: { updates: { mode: "off" } } }
        : undefined,
    ),
  );
  const baseReceiptsLayer =
    options.realReceipts === true
      ? UpdateReceipts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              Layer.succeed(UpdateDrain, drain),
              ServerConfig.layer({
                ...serverConfig,
                mode: options.desktop === true ? "desktop" : "web",
              }),
              Layer.succeed(
                ServiceLauncherClient.ServiceLauncherClient,
                ServiceLauncherClient.ServiceLauncherClient.of({
                  managed: options.desktop !== true,
                  protocol: SERVICE_LAUNCHER_PROTOCOL,
                  settledOutcome: options.settledOutcome,
                  requestUpdate: () => Effect.die("receipts never request updates"),
                  prepareTrial: () => Effect.undefined,
                  reportPreparing: Effect.void,
                }),
              ),
            ),
          ),
        )
      : Layer.mock(UpdateReceipts.UpdateReceipts)({
          recordHandoff: () => Effect.void,
          recordInstallFailure: () => Effect.void,
          recordPreInstallFailure: () => Effect.void,
          recordHold: () => Effect.succeed(true),
          settleAfterRestart: Effect.undefined,
          list: () => Effect.succeed([]),
        });
  const receiptsLayer = Layer.effect(
    UpdateReceipts.UpdateReceipts,
    Effect.gen(function* () {
      const inner = yield* UpdateReceipts.UpdateReceipts;
      return UpdateReceipts.UpdateReceipts.of({
        ...inner,
        recordHold: (input) =>
          Ref.update(holdReceiptWrites, (n) => n + 1).pipe(
            Effect.andThen(Ref.get(failRecordHold)),
            Effect.flatMap((shouldFail) =>
              shouldFail ? Effect.succeed(false) : inner.recordHold(input),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(baseReceiptsLayer));
  // Built in the test's scope, so the restart hold's drain links live as long as the test.
  const services = yield* Layer.build(
    Layer.effect(
      MachineRestartHold.MachineRestartHold,
      MachineRestartHold.make().pipe(
        Effect.map((machineHold) =>
          options.failBackgroundDrain === true
            ? {
                ...machineHold,
                drainInBackground: () =>
                  Effect.fail(
                    new MachineRestartHold.BackendRestartHoldError({
                      backend: "primary",
                      cause: "the local hold timed out",
                    }),
                  ),
              }
            : machineHold,
        ),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          DesktopTelemetryReceiver.layerTest({ desktopBackends: Stream.make(otherBackends) }),
          FetchHttpClient.layer,
          Layer.succeed(UpdateDrain, drain),
        ),
      ),
      Layer.provideMerge(Layer.merge(dependencies, receiptsLayer)),
    ),
  );
  const auto = yield* AutoUpdate.make().pipe(
    Effect.provide(services),
    Effect.provideService(AutoUpdate.AutoUpdateConditionProbe, () => Ref.get(condition)),
    Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
    Effect.provideService(HostProcess.KernelRelease, options.kernelRelease ?? "25.5.0"),
  );
  const receiptsService = yield* UpdateReceipts.UpdateReceipts.pipe(Effect.provide(services));
  const startDesktop = AutoUpdate.start().pipe(Effect.provide(services));
  const writeRecord = (record: unknown) =>
    fs
      .makeDirectory(path.dirname(recordPath), { recursive: true })
      .pipe(
        Effect.andThen(
          fs.writeFileString(
            recordPath,
            typeof record === "string" ? record : JSON.stringify(record),
          ),
        ),
      );
  return {
    auto,
    events,
    prepareEvents,
    desktopAssets,
    indexed,
    newest,
    undue,
    lookups,
    duringLookup,
    failUpdates,
    failRead,
    failLookup,
    updateSettings,
    drain,
    draining: SubscriptionRef.get(drain).pipe(Effect.map(({ holders }) => holders > 0)),
    writeRecord,
    hold,
    holdSeen,
    watchStarts,
    whilePreparing,
    handedOff,
    startDesktop,
    recordPath,
    otherHold,
    rebooting,
    rebootRequest,
    helperRan,
    preInstallFailure,
    activateFailure,
    failRecordHold,
    holdReceiptWrites,
    condition,
    receipts: receiptsService,
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerMac))(
  "automatic server update",
  (it) => {
    it.effect("waits while a chat holds a restart, then installs once it is released", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("a")] });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Deferred.await(harness.holdSeen);
        expect(harness.events).toEqual([]);

        yield* Effect.sync(() => harness.events.push("released"));
        yield* SubscriptionRef.set(harness.hold, { work: [] });
        yield* Fiber.join(check);

        expect(harness.events).toEqual(["released", `update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("waits while a chat is answering, with no background work", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* SubscriptionRef.set(harness.hold, { work: [], runningTurns: answering });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Deferred.await(harness.holdSeen);
        expect(harness.events).toEqual([]);

        yield* Effect.sync(() => harness.events.push("answered"));
        yield* SubscriptionRef.set(harness.hold, { work: [], runningTurns: [] });
        yield* Fiber.join(check);

        expect(harness.events).toEqual(["answered", `update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("waits for a turn another desktop backend runs, as the install stops it too", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          desktop: true,
          otherBackend: { work: [], runningTurns: answering },
        });
        const waiting = yield* Deferred.make<void>();
        const check = yield* Effect.forkChild(
          harness.auto.check().pipe(
            Effect.provide(
              Logger.layer([
                Logger.make(({ message }) => {
                  if (
                    Array.isArray(message) &&
                    message[0] === "Automatic update waiting for chats to finish."
                  ) {
                    Deferred.doneUnsafe(waiting, Exit.void);
                  }
                }),
              ]),
            ),
          ),
        );
        const first = yield* Effect.raceFirst(
          Deferred.await(waiting).pipe(Effect.as("waiting")),
          Fiber.join(check).pipe(Effect.as("installed")),
        );
        expect(first).toBe("waiting");
        expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);

        yield* Effect.sync(() => harness.events.push("released"));
        yield* Ref.set(harness.undue, NEWEST_AFTER);
        yield* SubscriptionRef.set(harness.otherHold, { work: [], runningTurns: [] });
        yield* Fiber.join(check);

        expect(harness.events).toEqual(["released", `update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("also waits for work that started while it waited", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("a")] });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Deferred.await(harness.holdSeen);

        yield* SubscriptionRef.set(harness.hold, { work: [work("a"), work("later")] });
        yield* SubscriptionRef.set(harness.hold, { work: [work("later")] });
        expect(harness.events).toEqual([]);

        yield* Effect.sync(() => harness.events.push("later ended"));
        yield* SubscriptionRef.set(harness.hold, { work: [] });
        yield* Fiber.join(check);

        expect(harness.events).toEqual(["later ended", `update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect.each([
      {
        name: "a chat starts background work",
        busy: { work: [work("started while preparing")] },
      },
      {
        name: "a chat starts answering",
        busy: { work: [], runningTurns: answering },
      },
    ])("waits again when $name while the release is prepared", ({ busy }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Ref.set(
          harness.whilePreparing,
          SubscriptionRef.set(harness.hold, busy).pipe(
            Effect.andThen(Ref.set(harness.whilePreparing, Effect.void)),
          ),
        );
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Queue.take(harness.watchStarts);
        // Not a failed attempt: the same check watches the chats again.
        yield* Queue.take(harness.watchStarts);
        expect(harness.events).toEqual([`update ${NEWER}`]);

        yield* SubscriptionRef.set(harness.hold, { work: [] });
        yield* Fiber.join(check);
        expect(harness.events).toEqual([`update ${NEWER}`, `update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("keeps the patience and drain deadlines when chats put the handoff off", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        // Each time the release is prepared, a chat starts answering.
        yield* Ref.set(
          harness.whilePreparing,
          SubscriptionRef.set(harness.hold, { work: [], runningTurns: answering }),
        );
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Queue.take(harness.watchStarts);
        yield* Queue.take(harness.watchStarts);
        expect(harness.events).toEqual([`update ${NEWER}`]);

        // The patience counts from the first wait, not from the put-off.
        yield* TestClock.adjust(
          Duration.subtract(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE, Duration.minutes(1)),
        );
        expect(yield* harness.draining).toBe(false);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* Queue.take(harness.watchStarts);
        expect(yield* harness.draining).toBe(true);

        // The drain empties the machine, and another chat starts while the release is prepared.
        yield* SubscriptionRef.set(harness.hold, { work: [] });
        yield* Queue.take(harness.watchStarts);
        expect(harness.events).toEqual([`update ${NEWER}`, `update ${NEWER}`]);

        // The drain also counts from its start: then the answering chat is cut.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
        yield* Fiber.join(check);
        expect(harness.events).toEqual([
          `update ${NEWER}`,
          `update ${NEWER}`,
          `update ${NEWER}`,
          `handoff ${NEWER}`,
        ]);
        // Scheduled starts stay held until the installer stops this server.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT);
        expect(yield* harness.draining).toBe(false);
      }),
    );

    it.effect(
      "puts the update off when the setting is turned off while the release is prepared",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* Ref.set(
            harness.whilePreparing,
            harness.updateSettings((current) => ({
              ...current,
              installUpdatesAutomatically: false,
            })),
          );
          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${NEWER}`]);

          // Not a failed attempt: the next check tries again at once.
          yield* Ref.set(harness.whilePreparing, Effect.void);
          yield* harness.updateSettings((current) => ({
            ...current,
            installUpdatesAutomatically: true,
          }));
          yield* harness.auto.check();
          expect(harness.events).toEqual([
            `update ${NEWER}`,
            `update ${NEWER}`,
            `handoff ${NEWER}`,
          ]);
        }),
    );

    it.effect(
      "drains a busy machine after the patience: holds scheduled starts, installs when turns end",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness();
          yield* SubscriptionRef.set(harness.hold, { work: [], runningTurns: answering });
          const check = yield* Effect.forkChild(harness.auto.check());
          yield* Queue.take(harness.watchStarts);
          expect(yield* harness.draining).toBe(false);

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);

          yield* Queue.take(harness.watchStarts);
          expect(yield* harness.draining).toBe(true);
          expect(harness.events).toEqual([]);

          yield* SubscriptionRef.set(harness.hold, { work: [], runningTurns: [] });
          yield* Fiber.join(check);

          expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
          // Scheduled starts stay held until the installer stops this server.
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT);
          expect(yield* harness.draining).toBe(false);
        }),
    );

    it.effect("cuts only turns still running at the drain limit", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* SubscriptionRef.set(harness.hold, { work: [], runningTurns: answering });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Queue.take(harness.watchStarts);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);

        yield* Queue.take(harness.watchStarts);
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
        yield* Fiber.join(check);

        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        // Scheduled starts stay held until the installer stops this server.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT);
        expect(yield* harness.draining).toBe(false);
      }),
    );

    it.effect(
      "starts a desktop install after patience and drain even with a turn still answering",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ desktop: true, answering: true, hold: [work("a")] });
          yield* harness.startDesktop;
          yield* Queue.take(harness.watchStarts);
          expect(yield* harness.draining).toBe(false);

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);

          yield* Queue.take(harness.watchStarts);
          expect(yield* harness.draining).toBe(true);
          expect(harness.events).toEqual([]);

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
          expect(harness.events).toEqual([]);
          yield* SubscriptionRef.set(harness.hold, { runningTurns: answering, work: [] });
          yield* Deferred.await(harness.handedOff);
          expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        }),
    );

    it.effect("still waits for background work after the patience", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("a")] });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Queue.take(harness.watchStarts);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);

        yield* Queue.take(harness.watchStarts);
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
        expect(harness.events).toEqual([]);

        yield* SubscriptionRef.set(harness.hold, { work: [], runningTurns: answering });
        yield* Fiber.join(check);
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("stops waiting for background work that outlasts the cut by the grace", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("never ends")] });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Queue.take(harness.watchStarts);

        // Each phase starts when the one before it runs out, so the grace ends a minute after this.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
        yield* Queue.take(harness.watchStarts);
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
        yield* Queue.take(harness.watchStarts);
        yield* TestClock.adjust(
          Duration.subtract(AutoUpdate.AUTO_UPDATE_CUT_GRACE, Duration.minutes(1)),
        );
        expect(harness.events).toEqual([]);

        yield* TestClock.adjust(Duration.minutes(1));
        yield* Fiber.join(check);
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("ends the wait when the schedule changes while releases are looked up", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("a")] });
        yield* Ref.set(
          harness.duringLookup,
          harness.updateSettings((current) => ({ ...current, automaticUpdateTime: "05:00" })),
        );
        // Background work holds the update, so only the change can end this check.
        const lines = yield* updateLines(harness.auto.check());
        expect(harness.events).toEqual([]);
        // Its log would otherwise end on the wait, as if the install were still under way.
        expect(lines.at(-1)).toEqual([
          "Automatic update check ended without an install.",
          { targetVersion: NEWER, settingsChanged: true },
        ]);
      }),
    );

    it.effect("names the release it last tried when a newer one came out while it waited", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("a")] });
        yield* Ref.set(harness.failUpdates, true);
        const check = yield* Effect.forkChild(updateLines(harness.auto.check()));
        yield* Deferred.await(harness.holdSeen);
        yield* Ref.set(harness.newest, NEWEST_AFTER);
        yield* SubscriptionRef.set(harness.hold, { work: [] });
        const lines = yield* Fiber.join(check);
        expect(harness.events).toEqual([`update ${NEWEST_AFTER}`]);
        expect(lines.at(-1)).toEqual([
          "Automatic update check ended without an install.",
          { targetVersion: NEWEST_AFTER, settingsChanged: false },
        ]);
      }),
    );

    it.effect("reports an accepted handoff whose hold cannot start as handed off", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ failBackgroundDrain: true });
        const lines = yield* updateLines(harness.auto.check());
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        expect(lines.map(([message]) => message).slice(-2)).toEqual([
          "Automatic update handed to its installer.",
          "Automatic update could not hold scheduled starts after its handoff.",
        ]);
        expect(lines.map(([message]) => message)).not.toContain(
          "Automatic update failed at the handoff.",
        );
        // A server the installer does not stop still says so, though nothing holds its starts.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT);
        yield* Effect.yieldNow;
        expect(lines.at(-1)?.[0]).toBe("Automatic update handoff did not stop this server.");
      }),
    );

    it.effect("keeps scheduled starts held after the handoff until the installer stops it", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const lines = yield* updateLines(harness.auto.check());
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        expect(lines.at(-1)?.[0]).toBe("Automatic update handed to its installer.");
        expect(yield* harness.draining).toBe(true);

        yield* TestClock.adjust(
          Duration.subtract(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT, Duration.seconds(1)),
        );
        expect(yield* harness.draining).toBe(true);
        // A server still running then lets them go again.
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* harness.draining).toBe(false);
      }),
    );

    it.effect.each([
      { name: "a launcher installs the newest release", desktop: false, installs: NEWEST_AFTER },
      { name: "a desktop app installs the due release", desktop: true, installs: NEWER },
    ])("$name", ({ desktop, installs }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ desktop });
        yield* Ref.set(harness.undue, NEWEST_AFTER);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${installs}`, `handoff ${installs}`]);
      }),
    );

    describe("a desktop app whose newest releases lack its installer", () => {
      const zip = (version: string) => `T3-Code-${version}-arm64.zip`;
      const exe = (version: string) => `T3-Code-${version}-x64.exe`;
      const NO_MAC_BUILD = "999.0.2";
      // These tests share one clock, which the others move forward.
      const afterInstallTime = Date.parse("2999-01-01T00:00:00Z");
      // The macOS build of a release is attached hours after it, or never when no runner starts.
      const releaseIndex = [
        indexedRelease(NO_MAC_BUILD, {
          [exe(NO_MAC_BUILD)]: LONG_PUBLISHED,
          [`${zip(NO_MAC_BUILD)}.blockmap`]: LONG_PUBLISHED,
          [`t3-${NO_MAC_BUILD}-darwin-arm64.zip`]: LONG_PUBLISHED,
          "latest-mac.yml": LONG_PUBLISHED,
        }),
        indexedRelease(NEWEST_AFTER, {
          [exe(NEWEST_AFTER)]: LONG_PUBLISHED,
          [zip(NEWEST_AFTER)]: afterInstallTime,
        }),
        indexedRelease(NEWER, { [exe(NEWER)]: LONG_PUBLISHED, [zip(NEWER)]: LONG_PUBLISHED }),
      ];

      it.effect.each([
        { name: "a Mac", platform: "darwin", installs: NEWER },
        { name: "Windows", platform: "win32", installs: NO_MAC_BUILD },
        {
          name: "Windows with its server in WSL",
          platform: "linux",
          kernelRelease: "6.6.87.2-microsoft-standard-WSL2",
          installs: NO_MAC_BUILD,
        },
      ] as const)("asks $name for a release it can install", ({ installs, ...host }) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ desktop: true, releaseIndex, ...host });
          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${installs}`, `handoff ${installs}`]);
        }),
      );

      it.effect("has nothing to install until one has it", () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            desktop: true,
            releaseIndex: releaseIndex.slice(0, 2),
          });
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
        }),
      );

      it.effect("leaves a launcher on the newest release", () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ releaseIndex });
          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${NO_MAC_BUILD}`, `handoff ${NO_MAC_BUILD}`]);
        }),
      );
    });

    it.effect.each([
      {
        arch: "x64",
        names: [`T3-Code-${NEWER}-arm64.zip`, `T3-Code-${NEWER}-x64.zip`],
        expected: [`T3-Code-${NEWER}-x64.zip`],
      },
      {
        arch: "arm64",
        names: [`T3-Code-${NEWER}-x64.zip`, `T3-Code-${NEWER}-arm64.zip`],
        expected: [`T3-Code-${NEWER}-arm64.zip`],
      },
      { arch: "x64", names: [`T3-Code-${NEWER}-arm64.zip`], expected: [] },
      {
        arch: "x64",
        names: [`T3-Code-${NEWER}-x64.zip`, `T3-Code-${NEWER}-x86_64.zip`],
        expected: [],
      },
    ])("pins only one matching $arch installer from $names", ({ arch, names, expected }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          desktop: true,
          desktopTarget: { platform: "darwin", arch, packageKind: "zip" },
          releaseIndex: [
            indexedRelease(NEWER, Object.fromEntries(names.map((name) => [name, LONG_PUBLISHED]))),
          ],
        });
        yield* harness.auto.check();
        expect(harness.desktopAssets).toEqual(expected);
        if (expected.length === 0) expect(harness.events).toEqual([]);
      }),
    );

    it.effect("selects the signed-off .deb package for a Linux .deb installation", () =>
      Effect.gen(function* () {
        const deb = `T3-Code-${NEWER}-x64.deb`;
        const harness = yield* makeHarness({
          desktop: true,
          platform: "linux",
          desktopTarget: { platform: "linux", arch: "x64", packageKind: "deb" },
          releaseIndex: [
            indexedRelease(NEWER, {
              [deb]: LONG_PUBLISHED,
              [`T3-Code-${NEWER}-x64.AppImage`]: LONG_PUBLISHED,
            }),
          ],
        });
        yield* harness.auto.check();
        expect(harness.desktopAssets).toEqual([deb]);
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("holds a desktop release without immutable release and asset IDs", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          desktop: true,
          releaseIndex: [
            {
              tag_name: `v${NEWER}`,
              published_at: isoTime(LONG_PUBLISHED),
              assets: [
                {
                  name: `T3-Code-${NEWER}-arm64.zip`,
                  created_at: isoTime(LONG_PUBLISHED),
                  digest: `sha256:${"a".repeat(64)}`,
                },
              ],
            },
          ],
        });
        const lines = yield* updateLines(harness.auto.check());
        expect(harness.events).toEqual([]);
        expect(lines).toContainEqual([
          "Automatic update is holding off an unpinnable desktop release.",
          { targetVersion: NEWER, reason: "missing-identity" },
        ]);
      }),
    );

    it.effect.each(["release-id", "asset-id", "digest", "gone"] as const)(
      "holds the handoff when the staged release changes in the index (%s)",
      (change) =>
        Effect.gen(function* () {
          const release = indexedRelease(NEWER, { [`T3-Code-${NEWER}-arm64.zip`]: LONG_PUBLISHED });
          const harness = yield* makeHarness({
            desktop: true,
            hold: [work("a")],
            releaseIndex: [release],
          });
          const check = yield* Effect.forkChild(harness.auto.check());
          yield* Deferred.await(harness.holdSeen);
          yield* Ref.set(
            harness.indexed,
            change === "gone"
              ? []
              : [
                  {
                    ...release,
                    id: change === "release-id" ? release.id + 1 : release.id,
                    assets: release.assets.map((asset) => ({
                      ...asset,
                      id: change === "asset-id" ? asset.id + 1 : asset.id,
                      digest: change === "digest" ? `sha256:${"b".repeat(64)}` : asset.digest,
                    })),
                  },
                ],
          );
          yield* SubscriptionRef.set(harness.hold, { work: [] });
          yield* Fiber.join(check);
          expect(harness.events).toEqual([]);
        }),
    );

    it.effect("does nothing with the setting off", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ enabled: false });
        yield* harness.auto.check();

        expect(harness.events).toEqual([]);
        expect(yield* Ref.get(harness.lookups)).toBe(0);
      }),
    );

    it.effect("ends the drain when automatic updates are turned off", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ hold: [work("a")] });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Deferred.await(harness.holdSeen);
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
        expect(yield* harness.draining).toBe(true);

        yield* harness.updateSettings((current) => ({
          ...current,
          installUpdatesAutomatically: false,
        }));
        yield* Fiber.join(check);

        expect(harness.events).toEqual([]);
        expect(yield* harness.draining).toBe(false);
      }),
    );

    it.effect("counts a failed drain acquisition before preparation", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* SubscriptionRef.set(harness.drain, { holders: 0, peopleHolders: 0, admitting: 1 });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* SubscriptionRef.changes(harness.drain).pipe(
          Stream.filter(({ holders }) => holders === 1),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(check);
        const fs = yield* FileSystem.FileSystem;
        expect(JSON.parse(yield* fs.readFileString(harness.recordPath))).toMatchObject({
          attempts: 1,
          targetVersion: NEWER,
        });
        expect(harness.events).toEqual([]);
        yield* SubscriptionRef.set(harness.drain, { holders: 0, peopleHolders: 0, admitting: 0 });
        yield* harness.auto.check();
        expect(harness.events).toEqual([]);
      }),
    );

    it.effect.each([false, true])("backs off after a failed final read, after patience %s", (cut) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ answering: cut });
        yield* Ref.set(h.whilePreparing, Ref.set(h.failRead, true));
        const check = yield* Effect.forkChild(h.auto.check());
        yield* Deferred.await(h.holdSeen);
        if (cut) {
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
        }
        yield* Fiber.join(check);
        expect(h.events).toEqual([`update ${NEWER}`]);
        const fs = yield* FileSystem.FileSystem;
        expect(JSON.parse(yield* fs.readFileString(h.recordPath))).toMatchObject({
          attempts: 1,
          targetVersion: NEWER,
        });
        yield* h.auto.check();
        expect(h.events).toHaveLength(1);
      }),
    );

    it.effect("the running loop wakes at the daily time and the first retry", () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const before = DateTime.makeZonedUnsafe(
          { year: 2026, month: 11, day: 18, hour: 2, minute: 59 },
          {
            timeZone: DateTime.zoneMakeLocal(),
            adjustForTimeZone: true,
          },
        );
        yield* TestClock.setTime(DateTime.toEpochMillis(before));
        yield* Ref.set(h.newest, packageJson.version);
        const clock = yield* Clock.Clock;
        const sleeps = yield* Queue.unbounded<number>();
        yield* h.startDesktop.pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Queue.offer(sleeps, Duration.toMillis(duration)).pipe(
                Effect.andThen(clock.sleep(duration)),
              ),
          }),
        );
        expect(yield* Queue.take(sleeps)).toBe(60_000);
        yield* Ref.set(h.newest, NEWER);
        yield* Ref.set(h.failUpdates, true);
        yield* TestClock.adjust("1 minute");
        const nextCheck = yield* Stream.fromQueue(sleeps).pipe(
          Stream.filter((delay) => delay === 15 * 60_000 || delay === 30 * 60_000),
          Stream.runHead,
        );
        expect(nextCheck).toEqual(Option.some(15 * 60_000));
        expect(h.events).toHaveLength(1);
        yield* Ref.set(h.failUpdates, false);
        yield* TestClock.adjust("14 minutes");
        expect(h.events).toHaveLength(1);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(h.handedOff);
        expect(h.events).toEqual([`update ${NEWER}`, `update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("leaves a release the launcher rolled back alone, and takes the next one", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          settledOutcome: {
            id: "u0",
            fromVersion: packageJson.version,
            targetVersion: NEWER,
            status: "rolled-back",
          },
        });
        yield* harness.auto.check();
        yield* Ref.set(harness.undue, NEWEST_AFTER);
        yield* harness.auto.check();
        expect(harness.events).toEqual([]);

        yield* Ref.set(harness.newest, NEWEST_AFTER);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWEST_AFTER}`, `handoff ${NEWEST_AFTER}`]);
      }),
    );

    it.effect("leaves a desktop release that did not apply alone", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ desktop: true, notAppliedDesktopVersion: NEWER });
        yield* harness.auto.check();
        expect(harness.events).toEqual([]);

        yield* Ref.set(harness.newest, NEWEST_AFTER);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWEST_AFTER}`, `handoff ${NEWEST_AFTER}`]);
      }),
    );

    it.effect("waits out an attempt recorded before a restart of the same version", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.writeRecord({
          fromVersion: packageJson.version,
          targetVersion: NEWER,
          attempts: 1,
          retryAtMillis:
            (yield* Clock.currentTimeMillis) + Duration.toMillis(AutoUpdate.AUTO_UPDATE_RETRY_BASE),
        });
        yield* harness.auto.check();
        expect(harness.events).toEqual([]);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("ignores an attempt recorded by an older version", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.writeRecord({
          fromVersion: "0.0.1",
          targetVersion: NEWER,
          attempts: 3,
          retryAtMillis: (yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.days(1)),
        });
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("replaces an unreadable record", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const fs = yield* FileSystem.FileSystem;
        yield* harness.writeRecord(`{"localDay":"2026-11-18"`);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        expect(JSON.parse(yield* fs.readFileString(harness.recordPath))).toMatchObject({
          fromVersion: packageJson.version,
          targetVersion: NEWER,
          attempts: 1,
        });
      }),
    );

    it.effect("waits before trying again when a handoff leaves the same version running", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.auto.check();
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toHaveLength(4);
      }),
    );

    it.effect("retries a release whose launcher update failed once the wait is over", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          settledOutcome: {
            id: "u0",
            fromVersion: packageJson.version,
            targetVersion: NEWER,
            status: "failed",
          },
        });
        yield* harness.writeRecord({
          fromVersion: packageJson.version,
          targetVersion: NEWER,
          attempts: 1,
          retryAtMillis:
            (yield* Clock.currentTimeMillis) + Duration.toMillis(AutoUpdate.AUTO_UPDATE_RETRY_BASE),
        });
        yield* harness.auto.check();
        expect(harness.events).toEqual([]);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("backs off after a failed attempt for the same version, doubling each time", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Ref.set(harness.failUpdates, true);

        yield* harness.auto.check();
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`]);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toHaveLength(2);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toHaveLength(2);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toHaveLength(3);
      }),
    );

    it.effect("waits out a failure even when a newer release appears", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Ref.set(harness.failUpdates, true);
        yield* harness.auto.check();

        yield* Ref.set(harness.newest, NEWEST_AFTER);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`]);

        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_RETRY_BASE);
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `update ${NEWEST_AFTER}`]);
      }),
    );

    it.effect("does nothing when already on the newest release", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Ref.set(harness.newest, packageJson.version);
        yield* harness.auto.check();

        expect(harness.events).toEqual([]);
      }),
    );

    it("caps the retry delay", () => {
      expect(Duration.toMinutes(AutoUpdate.autoUpdateRetryDelay(1))).toBe(15);
      expect(Duration.toMinutes(AutoUpdate.autoUpdateRetryDelay(2))).toBe(30);
      expect(AutoUpdate.autoUpdateRetryDelay(50)).toEqual(AutoUpdate.AUTO_UPDATE_RETRY_MAX);
    });

    it.effect("pre-stages boot-service releases before acquiring the update drain", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ answering: true });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Deferred.await(harness.holdSeen);
        expect(yield* harness.draining).toBe(false);

        // Patience expires: pre-staging runs while still not draining, then drain begins.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
        expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
        expect(yield* harness.draining).toBe(true);

        // Once the chat finishes, activation hands off cleanly without re-preparing inside drain.
        yield* SubscriptionRef.set(harness.hold, { work: [] });
        yield* Fiber.join(check);
        expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
      }),
    );

    it.effect("backs off without acquiring update drain when boot-service pre-staging fails", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ answering: true, failUpdates: true });
        const check = yield* Effect.forkChild(harness.auto.check());
        yield* Deferred.await(harness.holdSeen);
        expect(yield* harness.draining).toBe(false);

        // Patience expires: pre-staging fails before drain is acquired, so drain never turns on.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
        yield* Fiber.join(check);
        expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
        expect(harness.events).toEqual([`update ${NEWER}`]);
        expect(yield* harness.draining).toBe(false);

        // Backoff holds the next check without retrying prepare.
        yield* harness.auto.check();
        expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
      }),
    );

    it.effect.each(["new-target", "db-shrank", "free-space-grew", "build-changed"] as const)(
      "holds a failed backup precondition without draining and records the hold receipt until %s",
      (recovery) =>
        Effect.gen(function* () {
          const reason =
            "Database backup precondition failed (db-backup-space): Not enough free disk space to back up the database before updating: 10.5 GB needed, 8.0 GB free.";
          const harness = yield* makeHarness({
            answering: true,
            realReceipts: true,
            preInstallFailure: {
              code: "db-backup-space",
              reason,
              neededFreeBytes: 11 * 1024 ** 3,
            },
          });

          const first = yield* Effect.forkChild(harness.auto.check());
          yield* Deferred.await(harness.holdSeen);
          expect(yield* harness.draining).toBe(false);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          yield* Fiber.join(first);

          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(harness.events).toEqual([`update ${NEWER}`]);
          expect(yield* harness.draining).toBe(false);

          const afterFirst = yield* harness.receipts.list({ limit: 10 });
          expect(afterFirst).toHaveLength(1);
          expect(afterFirst[0]).toMatchObject({
            targetVersion: NEWER,
            drainMs: 0,
            turnsCut: {},
            installer: { outcome: "failed", reason },
          });

          // Chats finish and the next scheduled check arrives; same target + unchanged conditions must hold without re-probing or draining.
          yield* SubscriptionRef.set(harness.hold, { work: [] });
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();

          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(harness.events).toEqual([`update ${NEWER}`]);
          expect(yield* harness.draining).toBe(false);

          const afterSecond = yield* harness.receipts.list({ limit: 10 });
          expect(afterSecond).toHaveLength(2);
          expect(afterSecond[0]).toMatchObject({
            targetVersion: NEWER,
            drainMs: 0,
            turnsCut: {},
            installer: { outcome: "not-applied", reason },
            hold: { reason },
          });

          // Further scheduled checks with unchanged conditions keep the hold without duplicating hold receipts.
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(yield* harness.receipts.list({ limit: 10 })).toHaveLength(2);

          // Changing a relevant condition clears the hold and lets the update proceed.
          yield* Ref.set(harness.preInstallFailure, undefined);
          let expectedTarget = NEWER;
          if (recovery === "new-target") {
            expectedTarget = NEWEST_AFTER;
            yield* Ref.set(harness.newest, NEWEST_AFTER);
          } else if (recovery === "db-shrank") {
            yield* Ref.update(harness.condition, (prev) => ({
              ...prev,
              dbSizeBytes: 8 * 1024 ** 3,
            }));
          } else if (recovery === "free-space-grew") {
            yield* Ref.update(harness.condition, (prev) => ({
              ...prev,
              freeBytes: 12 * 1024 ** 3,
            }));
          } else {
            yield* Ref.update(harness.condition, (prev) => ({
              ...prev,
              build: "build-2",
            }));
          }

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events).toEqual([
            `update ${NEWER}`,
            `update ${expectedTarget}`,
            `handoff ${expectedTarget}`,
          ]);
        }),
    );

    it.effect(
      "holds a release whose launcher snapshot failed with db-backup-failed until conditions change",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            realReceipts: true,
            settledOutcome: {
              id: "u-backup-fail",
              fromVersion: packageJson.version,
              targetVersion: NEWER,
              status: "failed",
              reason: "db-backup-failed",
            },
          });

          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([]);
          expect(harness.events).toEqual([]);
          expect(yield* harness.draining).toBe(false);

          const heldReceipts = yield* harness.receipts.list({ limit: 10 });
          expect(heldReceipts).toHaveLength(1);
          expect(heldReceipts[0]).toMatchObject({
            targetVersion: NEWER,
            drainMs: 0,
            turnsCut: {},
            installer: { outcome: "not-applied", reason: "db-backup-failed" },
            hold: { reason: "db-backup-failed" },
          });

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
          expect(yield* harness.receipts.list({ limit: 10 })).toHaveLength(1);

          yield* Ref.update(harness.condition, (prev) => ({
            ...prev,
            freeBytes: 16 * 1024 ** 3,
          }));
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        }),
    );

    it.effect(
      "rechecks a held release when an inaccessible backup volume becomes measurable again and persists a fresh hold if it still fails",
      () =>
        Effect.gen(function* () {
          const initialReason =
            "Database backup precondition failed (db-backup-failed): could not verify that the database backup can be created before updating. The server was not stopped.";
          const pinReason =
            "Database backup precondition failed (db-pin-failed): the SQLite WAL could not be pinned before updating. The server was not stopped.";
          const harness = yield* makeHarness({
            realReceipts: true,
            initialCondition: { freeBytes: null, dbSizeBytes: null },
            preInstallFailure: {
              code: "db-backup-failed",
              reason: initialReason,
            },
          });

          // Check 1: backup directory and DB are inaccessible (null), holds without draining.
          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(yield* harness.draining).toBe(false);

          // Check 2: backup directory remains inaccessible (null), hold stays active.
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toHaveLength(1);
          const whileUnmounted = yield* harness.receipts.list({ limit: 10 });
          expect(whileUnmounted).toHaveLength(2);
          expect(whileUnmounted[0]).toMatchObject({
            targetVersion: NEWER,
            hold: { reason: initialReason },
          });

          // Check 3: freeBytes transitions from null to measurable (even 1 KiB), triggering a non-draining retry; a new failure persists a fresh hold.
          yield* Ref.update(harness.condition, (prev) => ({
            ...prev,
            freeBytes: 1_024,
          }));
          yield* Ref.set(harness.preInstallFailure, {
            code: "db-pin-failed",
            reason: pinReason,
          });
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([
            { version: NEWER, draining: false },
            { version: NEWER, draining: false },
          ]);
          expect(yield* harness.draining).toBe(false);

          // Check 4: unchanged measurable freeBytes (1 KiB) and null dbSizeBytes now hold the new db-pin-failed failure without retrying.
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toHaveLength(2);
          const afterFreshHold = yield* harness.receipts.list({ limit: 10 });
          expect(afterFreshHold[0]).toMatchObject({
            targetVersion: NEWER,
            hold: { reason: pinReason },
          });

          // Check 5: dbSizeBytes transitions from null to measurable and precondition succeeds, handing off cleanly.
          yield* Ref.update(harness.condition, (prev) => ({
            ...prev,
            dbSizeBytes: 16 * 1024 ** 3,
          }));
          yield* Ref.set(harness.preInstallFailure, undefined);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events.at(-1)).toBe(`handoff ${NEWER}`);
        }),
    );

    it.effect(
      "releases an active automatic drain before preparing a newer release published during the drain",
      () =>
        Effect.gen(function* () {
          const reason =
            "Not enough free disk space to back up the database before updating: 12.0 GB needed, 8.0 GB free. Free up disk space and try again. The server was not stopped.";
          const harness = yield* makeHarness({
            answering: true,
            realReceipts: true,
          });
          const check = yield* Effect.forkChild(harness.auto.check());
          yield* Deferred.await(harness.holdSeen);
          expect(yield* harness.draining).toBe(false);

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(yield* harness.draining).toBe(true);

          // A newer release appears while draining, and its backup precondition fails.
          yield* Ref.set(harness.newest, NEWEST_AFTER);
          yield* Ref.set(harness.preInstallFailure, {
            code: "db-backup-space",
            reason,
            neededFreeBytes: 12 * 1024 ** 3,
          });
          yield* SubscriptionRef.set(harness.hold, { work: [] });
          yield* Fiber.join(check);

          // Replacement preparation ran only after releasing the drain bound to NEWER.
          expect(harness.prepareEvents).toEqual([
            { version: NEWER, draining: false },
            { version: NEWEST_AFTER, draining: false },
          ]);
          expect(yield* harness.draining).toBe(false);
          const receipts = yield* harness.receipts.list({ limit: 10 });
          expect(receipts).toHaveLength(1);
          expect(receipts[0]).toMatchObject({
            targetVersion: NEWEST_AFTER,
            drainMs: 0,
            installer: { outcome: "failed", reason },
          });

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toHaveLength(2);
          const afterHold = yield* harness.receipts.list({ limit: 10 });
          expect(afterHold).toHaveLength(2);
          expect(afterHold[0]).toMatchObject({
            targetVersion: NEWEST_AFTER,
            hold: { reason },
          });
        }),
    );

    it.effect(
      "holds a late launcher backup refusal at handoff without double-counting the attempt",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const reason =
            "Not enough free disk space to back up the database before updating: 11.0 GB needed, 7.5 GB free. Free up disk space and try again. The server was not stopped.";
          const harness = yield* makeHarness({
            realReceipts: true,
            activateFailure: {
              code: "db-backup-space",
              reason,
              neededFreeBytes: 11 * 1024 ** 3,
            },
          });

          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${NEWER}`]);
          expect(yield* harness.draining).toBe(false);
          const persisted = JSON.parse(yield* fs.readFileString(harness.recordPath)) as {
            readonly attempts: number;
            readonly preInstallHold?: { readonly code: string; readonly receiptRecorded: boolean };
          };
          expect(persisted.attempts).toBe(1);
          expect(persisted.preInstallHold).toMatchObject({
            code: "db-backup-space",
            receiptRecorded: false,
          });
          const afterFirst = yield* harness.receipts.list({ limit: 10 });
          expect(afterFirst).toHaveLength(1);
          expect(afterFirst[0]).toMatchObject({
            targetVersion: NEWER,
            installer: { outcome: "failed", reason },
          });

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${NEWER}`]);
          const afterSecond = yield* harness.receipts.list({ limit: 10 });
          expect(afterSecond).toHaveLength(2);
          expect(afterSecond[0]).toMatchObject({
            targetVersion: NEWER,
            installer: { outcome: "not-applied", reason },
            hold: { reason },
          });
        }),
    );

    it.effect(
      "holds an untyped legacy launcher backup refusal after the attempt was already counted",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const legacyReason =
            "Not enough free disk space to back up the database before updating: 11.0 GB needed, 7.5 GB free. Free up disk space and try again. The server was not stopped.";
          const decoded = decodeServiceLauncherParentMessage({
            type: "update-rejected",
            reason: legacyReason,
          });
          expect(decoded).toMatchObject({
            type: "update-rejected",
            code: "db-backup-space",
            neededFreeBytes: Math.ceil(11.05 * 1024 ** 3),
          });
          if (decoded?.type !== "update-rejected" || decoded.code === undefined) {
            return yield* Effect.die("expected normalized legacy update-rejected message");
          }
          const harness = yield* makeHarness({
            realReceipts: true,
            activateFailure: {
              code: decoded.code,
              reason: decoded.reason,
              ...(decoded.neededFreeBytes === undefined
                ? {}
                : { neededFreeBytes: decoded.neededFreeBytes }),
            },
          });

          yield* harness.auto.check();
          expect(harness.events).toEqual([`update ${NEWER}`]);
          const persisted = JSON.parse(yield* fs.readFileString(harness.recordPath)) as {
            readonly attempts: number;
            readonly preInstallHold?: {
              readonly code: string;
              readonly neededFreeBytes?: number;
            };
          };
          expect(persisted.attempts).toBe(1);
          expect(persisted.preInstallHold).toMatchObject({
            code: "db-backup-space",
            neededFreeBytes: Math.ceil(11.05 * 1024 ** 3),
          });

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(harness.events).toEqual([`update ${NEWER}`]);
          const receipts = yield* harness.receipts.list({ limit: 10 });
          expect(receipts).toHaveLength(2);
          expect(receipts[0]).toMatchObject({
            targetVersion: NEWER,
            installer: { outcome: "not-applied", reason: legacyReason },
            hold: { reason: legacyReason },
          });
        }),
    );

    it.effect(
      "preserves the original drain and cut-grace deadlines when newer releases arrive mid-drain",
      () =>
        Effect.gen(function* () {
          const drainStart = yield* Clock.currentTimeMillis;
          const drainHarness = yield* makeHarness({ answering: true });
          const drainCheck = yield* Effect.forkChild(drainHarness.auto.check());
          yield* Deferred.await(drainHarness.holdSeen);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          expect(drainHarness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);
          expect(yield* drainHarness.draining).toBe(true);

          yield* TestClock.adjust("2 hours");
          yield* Ref.set(drainHarness.newest, NEWEST_AFTER);
          yield* TestClock.adjust("1 hour");
          yield* Fiber.join(drainCheck);

          expect((yield* Clock.currentTimeMillis) - drainStart).toBe(
            Duration.toMillis(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE) +
              Duration.toMillis(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT),
          );
          expect(drainHarness.prepareEvents).toEqual([
            { version: NEWER, draining: false },
            { version: NEWEST_AFTER, draining: false },
          ]);
          expect(drainHarness.events).toEqual([
            `update ${NEWEST_AFTER}`,
            `handoff ${NEWEST_AFTER}`,
          ]);

          const graceStart = yield* Clock.currentTimeMillis;
          const graceHarness = yield* makeHarness({ hold: [work("stuck")] });
          const graceCheck = yield* Effect.forkChild(graceHarness.auto.check());
          yield* Deferred.await(graceHarness.holdSeen);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
          yield* TestClock.adjust("30 minutes");
          yield* Ref.set(graceHarness.newest, NEWEST_AFTER);
          yield* TestClock.adjust("30 minutes");
          yield* Fiber.join(graceCheck);

          expect((yield* Clock.currentTimeMillis) - graceStart).toBe(
            Duration.toMillis(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE) +
              Duration.toMillis(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT) +
              Duration.toMillis(AutoUpdate.AUTO_UPDATE_CUT_GRACE),
          );
          expect(graceHarness.prepareEvents).toEqual([
            { version: NEWER, draining: false },
            { version: NEWEST_AFTER, draining: false },
          ]);
          expect(graceHarness.events).toEqual([
            `update ${NEWEST_AFTER}`,
            `handoff ${NEWEST_AFTER}`,
          ]);
        }),
    );

    it.effect("retries recording the hold receipt when an earlier persistence attempt failed", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const reason =
          "Not enough free disk space to back up the database before updating: 10.5 GB needed, 8.0 GB free. Free up disk space and try again. The server was not stopped.";
        const harness = yield* makeHarness({
          realReceipts: true,
          failRecordHold: true,
          preInstallFailure: {
            code: "db-backup-space",
            reason,
            neededFreeBytes: 11 * 1024 ** 3,
          },
        });

        yield* harness.auto.check();
        expect(yield* harness.receipts.list({ limit: 10 })).toHaveLength(1);

        // Check 2: hold blocks draining, recordHold fails (returns false), receiptRecorded stays false.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
        yield* harness.auto.check();
        expect(yield* Ref.get(harness.holdReceiptWrites)).toBe(1);
        expect(yield* harness.receipts.list({ limit: 10 })).toHaveLength(1);
        const afterFailedWrite = JSON.parse(yield* fs.readFileString(harness.recordPath)) as {
          readonly preInstallHold?: { readonly receiptRecorded: boolean };
        };
        expect(afterFailedWrite.preInstallHold?.receiptRecorded).toBe(false);

        // Check 3: disk recovers enough to persist the receipt; recordHold succeeds once.
        yield* Ref.set(harness.failRecordHold, false);
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
        yield* harness.auto.check();
        expect(yield* Ref.get(harness.holdReceiptWrites)).toBe(2);
        const afterRetry = yield* harness.receipts.list({ limit: 10 });
        expect(afterRetry).toHaveLength(2);
        expect(afterRetry[0]?.hold).toEqual({ reason });
        const afterSucceededWrite = JSON.parse(yield* fs.readFileString(harness.recordPath)) as {
          readonly preInstallHold?: { readonly receiptRecorded: boolean };
        };
        expect(afterSucceededWrite.preInstallHold?.receiptRecorded).toBe(true);

        // Check 4: receiptRecorded is now true, so no duplicate recordHold call occurs.
        yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
        yield* harness.auto.check();
        expect(yield* Ref.get(harness.holdReceiptWrites)).toBe(2);
        expect(yield* harness.receipts.list({ limit: 10 })).toHaveLength(2);
      }),
    );

    it.effect(
      "clears a small-database space hold once free space passes the full-copy threshold below 1 GiB clone headroom",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-auto-update-small-db-hold-",
          });
          const databasePath = path.join(root, "userdata", "state.sqlite");
          const mib = 1024 ** 2;
          yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
          yield* fs.writeFileString(databasePath, "");
          yield* fs.truncate(databasePath, 200 * mib);

          const firstFailure = yield* Effect.promise(() =>
            checkDatabaseBackupPrecondition(root, databasePath, {
              backupSpaceProbe: {
                readFreeBytes: () => Promise.resolve(128 * mib),
                avoidsFullCopy: () => Promise.resolve(true),
              },
            }),
          );
          expect(firstFailure?.code).toBe("db-backup-space");
          expect(firstFailure?.neededFreeBytes).toBe(Math.ceil(200 * mib * 1.05));
          if (firstFailure === undefined) {
            return yield* Effect.die("expected small database space failure at 128 MiB");
          }

          const initialCondition = yield* Effect.promise(() =>
            readDatabaseBackupCondition(root, databasePath, {
              readFreeBytes: () => Promise.resolve(128 * mib),
            }),
          );
          const harness = yield* makeHarness({
            realReceipts: true,
            initialCondition,
            preInstallFailure: firstFailure,
          });

          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);

          // At 128 MiB free, the hold blocks retries without draining.
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toHaveLength(1);

          // At 512 MiB free (above 210 MiB full-copy space, below 1 GiB clone headroom), both precondition and hold clear.
          const recoveredPrecondition = yield* Effect.promise(() =>
            checkDatabaseBackupPrecondition(root, databasePath, {
              backupSpaceProbe: {
                readFreeBytes: () => Promise.resolve(512 * mib),
                avoidsFullCopy: () => Promise.resolve(true),
              },
            }),
          );
          expect(recoveredPrecondition).toBeUndefined();
          const recoveredCondition = yield* Effect.promise(() =>
            readDatabaseBackupCondition(root, databasePath, {
              readFreeBytes: () => Promise.resolve(512 * mib),
            }),
          );
          yield* Ref.update(harness.condition, (prev) => ({
            ...prev,
            ...recoveredCondition,
          }));
          yield* Ref.set(harness.preInstallFailure, undefined);

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events).toEqual([
            `update ${NEWER}`,
            `update ${NEWER}`,
            `handoff ${NEWER}`,
          ]);
        }),
    );

    it.effect(
      "holds when runtime/db-backup cannot create staging directories and clears once writability returns",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-auto-update-unwritable-backup-",
          });
          const databasePath = path.join(root, "userdata", "state.sqlite");
          const blockedBackupFile = path.join(root, "runtime", "db-backup");
          yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
          yield* fs.writeFileString(databasePath, "sqlite-payload");
          yield* fs.makeDirectory(path.dirname(blockedBackupFile), { recursive: true });
          yield* fs.writeFileString(blockedBackupFile, "not-a-writable-directory");

          const failure = yield* Effect.promise(() =>
            checkDatabaseBackupPrecondition(root, databasePath, {
              backupSpaceProbe: { readFreeBytes: () => Promise.resolve(8 * 1024 ** 3) },
            }),
          );
          expect(failure?.code).toBe("db-backup-failed");
          if (failure === undefined) {
            return yield* Effect.die("expected unwritable backup precondition failure");
          }

          const unwritableCondition = yield* Effect.promise(() =>
            readDatabaseBackupCondition(root, databasePath, {
              readFreeBytes: () => Promise.resolve(8 * 1024 ** 3),
            }),
          );
          expect(unwritableCondition.freeBytes).toBeNull();

          const harness = yield* makeHarness({
            realReceipts: true,
            initialCondition: unwritableCondition,
            preInstallFailure: failure,
          });
          yield* harness.auto.check();
          expect(harness.prepareEvents).toEqual([{ version: NEWER, draining: false }]);

          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.prepareEvents).toHaveLength(1);

          yield* fs.remove(blockedBackupFile);
          const writableCondition = yield* Effect.promise(() =>
            readDatabaseBackupCondition(root, databasePath, {
              readFreeBytes: () => Promise.resolve(8 * 1024 ** 3),
            }),
          );
          expect(writableCondition.freeBytes).toBe(8 * 1024 ** 3);
          const recoveredPrecondition = yield* Effect.promise(() =>
            checkDatabaseBackupPrecondition(root, databasePath, {
              backupSpaceProbe: { readFreeBytes: () => Promise.resolve(8 * 1024 ** 3) },
            }),
          );
          expect(recoveredPrecondition).toBeUndefined();

          yield* Ref.update(harness.condition, (prev) => ({
            ...prev,
            ...writableCondition,
          }));
          yield* Ref.set(harness.preInstallFailure, undefined);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CHECK_INTERVAL);
          yield* harness.auto.check();
          expect(harness.events).toEqual([
            `update ${NEWER}`,
            `update ${NEWER}`,
            `handoff ${NEWER}`,
          ]);
        }),
    );

    it.effect("asks the installed release to reboot when the OS needs it", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ rebootRequired: true });
        yield* harness.auto.check();
        expect(harness.events).toEqual([`update ${NEWER}`, `handoff ${NEWER}`]);
        expect(yield* Ref.get(harness.rebootRequest)).toBe(NEWER);
      }),
    );

    it.effect("asks for no reboot when the OS does not need one", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.auto.check();
        expect(yield* Ref.get(harness.rebootRequest)).toBeUndefined();
      }),
    );

    it.effect("leaves the reboot to the installer's machine only for boot-service installs", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ desktop: true, rebootRequired: true });
        yield* harness.auto.check();
        expect(yield* Ref.get(harness.rebootRequest)).toBeUndefined();
      }),
    );

    describe("with no release to install", () => {
      /** The local install time on a fixed day, moved by `minutes`. */
      const atInstallTime = (minutes: number) =>
        TestClock.setTime(
          DateTime.toEpochMillis(
            DateTime.makeZonedUnsafe(
              { year: 2026, month: 11, day: 18, hour: 3, minute: 0 },
              { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
            ),
          ) +
            minutes * 60_000,
        );
      const noRelease = (options: HarnessOptions) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness(options);
          yield* Ref.set(harness.newest, packageJson.version);
          return harness;
        });

      it.effect("reboots at the install time with every start held", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* atInstallTime(5);
          const lines = yield* updateLines(harness.auto.check());
          expect(harness.events).toEqual(["reboot held"]);
          expect(lines.map(([message]) => message)).toEqual([
            "Automatic update found that the machine must reboot.",
          ]);
          // Until systemd stops this server, nothing new starts.
          expect(yield* harness.draining).toBe(true);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT);
          expect(yield* harness.draining).toBe(false);
        }),
      );

      it.effect("lets nothing start between the reboot and the stop", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* atInstallTime(0);
          const holders: Array<number> = [];
          const watch = yield* SubscriptionRef.changes(harness.drain).pipe(
            Stream.runForEach(({ holders: count }) => Effect.sync(() => holders.push(count))),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* harness.auto.check();
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(watch);
          const drained = holders.indexOf(
            0,
            holders.findIndex((count) => count > 0),
          );
          expect(holders.length).toBeGreaterThan(1);
          expect(drained).toBe(-1);
        }),
      );

      it.effect("leaves the reboot to the update installed tonight", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* atInstallTime(1);
          yield* Ref.set(harness.helperRan, yield* Clock.currentTimeMillis);
          yield* atInstallTime(5);
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
          expect(yield* harness.draining).toBe(false);
        }),
      );

      it.effect("leaves the reboot alone when a managed policy turned updates off", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true, updatesOff: true });
          yield* atInstallTime(0);
          const lines = yield* updateLines(harness.auto.check());
          expect(lines).toEqual([]);
          expect(harness.events).toEqual([]);
        }),
      );

      it.effect("still reboots after a helper run before the install time", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* atInstallTime(-60);
          yield* Ref.set(harness.helperRan, yield* Clock.currentTimeMillis);
          yield* atInstallTime(0);
          yield* harness.auto.check();
          expect(harness.events).toEqual(["reboot held"]);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_HANDOFF_STOP_LIMIT);
          expect(yield* harness.draining).toBe(false);
        }),
      );

      it.effect("waits for chats to finish before it reboots", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true, hold: [work("a")] });
          yield* atInstallTime(0);
          const check = yield* Effect.forkChild(harness.auto.check());
          yield* Deferred.await(harness.holdSeen);
          expect(harness.events).toEqual([]);

          yield* Effect.sync(() => harness.events.push("released"));
          yield* SubscriptionRef.set(harness.hold, { work: [] });
          yield* Fiber.join(check);
          expect(harness.events).toEqual(["released", "reboot held"]);
        }),
      );

      it.effect("drains after the patience and reboots once the chats finish", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true, answering: true });
          yield* atInstallTime(0);
          const check = yield* Effect.forkChild(harness.auto.check());
          yield* Deferred.await(harness.holdSeen);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          expect(yield* harness.draining).toBe(true);
          expect(harness.events).toEqual([]);

          yield* SubscriptionRef.set(harness.hold, { work: [] });
          yield* Fiber.join(check);
          expect(harness.events).toEqual(["reboot held"]);
        }),
      );

      it.effect("leaves the reboot for another night when a turn outlasts the drain", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true, answering: true });
          yield* atInstallTime(0);
          const check = yield* Effect.forkChild(updateLines(harness.auto.check()));
          yield* Queue.take(harness.watchStarts);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          yield* Queue.take(harness.watchStarts);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
          const lines = yield* Fiber.join(check);
          expect(harness.events).toEqual([]);
          expect(lines.map(([message]) => message)).toContain(
            "Automatic update check ended without a reboot.",
          );
          expect(yield* harness.draining).toBe(false);
        }),
      );

      it.effect("leaves the reboot for another night when background work outlasts the grace", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true, hold: [work("never ends")] });
          yield* atInstallTime(0);
          const check = yield* Effect.forkChild(harness.auto.check());
          yield* Queue.take(harness.watchStarts);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_IDLE_PATIENCE);
          yield* Queue.take(harness.watchStarts);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_DRAIN_LIMIT);
          yield* Queue.take(harness.watchStarts);
          yield* TestClock.adjust(AutoUpdate.AUTO_UPDATE_CUT_GRACE);
          yield* Fiber.join(check);
          expect(harness.events).toEqual([]);
          expect(yield* harness.draining).toBe(false);
        }),
      );

      it.effect("leaves the reboot alone when the release index cannot be read", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* Ref.set(harness.failLookup, true);
          yield* atInstallTime(0);
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
        }),
      );

      it.effect("leaves the reboot alone while a due release waits for its retry", () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ rebootRequired: true });
          yield* atInstallTime(0);
          yield* harness.writeRecord({
            fromVersion: packageJson.version,
            targetVersion: NEWER,
            attempts: 1,
            retryAtMillis:
              (yield* Clock.currentTimeMillis) +
              Duration.toMillis(AutoUpdate.AUTO_UPDATE_RETRY_BASE),
          });
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
        }),
      );

      it.effect("lets starts go again when the helper does not reboot", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* Ref.set(harness.rebooting, false);
          yield* atInstallTime(0);
          const lines = yield* updateLines(harness.auto.check());
          expect(harness.events).toEqual(["reboot held"]);
          expect(lines.at(-1)?.[0]).toBe("Automatic update check ended without a reboot.");
          expect(yield* harness.draining).toBe(false);
        }),
      );

      it.effect("tries the reboot once per night", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* Ref.set(harness.rebooting, false);
          yield* atInstallTime(0);
          yield* harness.auto.check();
          yield* atInstallTime(20);
          yield* harness.auto.check();
          expect(harness.events).toEqual(["reboot held"]);
        }),
      );

      it.effect.each([
        { name: "before the install time", minutes: -1 },
        { name: "after the install time's check", minutes: 30 },
      ])("leaves the reboot alone $name", ({ minutes }) =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ rebootRequired: true });
          yield* atInstallTime(minutes);
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
        }),
      );

      it.effect("leaves a desktop app's machine alone", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({ desktop: true, rebootRequired: true });
          yield* atInstallTime(0);
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
        }),
      );

      it.effect("does nothing when no reboot is required", () =>
        Effect.gen(function* () {
          const harness = yield* noRelease({});
          yield* atInstallTime(0);
          yield* harness.auto.check();
          expect(harness.events).toEqual([]);
          expect(yield* harness.draining).toBe(false);
        }),
      );
    });
  },
);
