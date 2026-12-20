import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ServerSelfUpdateError } from "@t3tools/contracts/serverUpdate";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NodeSqlite from "node:sqlite";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerActivation from "../serverActivation.ts";
import {
  bootServiceProgramOf,
  renderBootServicePlist,
  renderBootServiceTask,
} from "./bootService.ts";
import { posixLauncherScript, readPosixLauncherTarget } from "./pinnedRuntime.ts";
import {
  failedLauncherPath,
  pointServiceCurrentRuntime,
  readFailedLauncherRecord,
  readServiceCurrentVersion,
  readUnitReloadPending,
  recordUnitReloadPending,
  serviceCurrentEntryPath,
  unitReloadPendingPath,
} from "./serviceCurrentRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  decodeServiceUnit,
  encodeServiceTask,
  SERVICE_LAUNCHER_PROBE_ENV,
  SERVICE_LAUNCHER_PROBE_OK,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
} from "./serviceProtocol.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as UpdateReceipts from "./updateReceipts.ts";
import * as UpdateDrain from "./updateDrain.ts";

interface HarnessOptions {
  readonly mode?: "web" | "desktop";
  readonly managed?: boolean;
  readonly launcherProtocol?: 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly preflight?: "ready" | "blocked";
  readonly preflightMigratesDatabase?: boolean;
  readonly preflightDuration?: Duration.Input;
  readonly preflightStarted?: Deferred.Deferred<void>;
  readonly beforeDownload?: Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly requestUpdate?: ServiceLauncherClient.ServiceLauncherClient["Service"]["requestUpdate"];
  readonly desktopAppUpdate?: DesktopAppUpdate.DesktopAppUpdate["Service"];
  readonly policy?: ManagedPolicyDocument;
  /** What the server's parked work waits for: the launcher committing this version. */
  readonly activation?: Effect.Effect<void>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}

// The process list `lsof` prints when no t3 runtime is running.
const otherProcesses = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p42\nftxt\nn/bin/sh\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const archiveBytes = new TextEncoder().encode("not really a tarball");
const releaseHttpClient = (order: string[], urls: string[], beforeDownload?: Effect.Effect<void>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      urls.push(request.url);
      if (request.url.endsWith("/SHA256SUMS")) {
        const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", archiveBytes));
        const hex = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        return HttpClientResponse.fromWeb(
          request,
          new Response(`${hex}  t3-1.1.0-linux-x64.tar.gz\n`),
        );
      }
      if (beforeDownload) yield* beforeDownload;
      order.push("download");
      return HttpClientResponse.fromWeb(request, new Response(archiveBytes));
    }),
  );

const makeHarness = Effect.fn("test.make_self_update_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-self-update-test-" });
  const order: string[] = [];
  const urls: string[] = [];
  const preflightProtocols: Array<string | undefined> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        if (input.command === "busctl") {
          // No user bus: the unit directory falls back to XDG_CONFIG_HOME or ~/.config.
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (input.command === "lsof") return yield* otherProcesses.run(input);
        if (input.command === "sh" || input.command === "tar") {
          if (input.command === "sh") {
            // Emulate the POSIX promotion transaction on every test host.
            const [parentDir, version, stagingDir] = input.args.slice(-3);
            if (!parentDir || !version || !stagingDir)
              return yield* Effect.die("missing runtime paths");
            yield* fs.rename(stagingDir, path.join(parentDir, version)).pipe(Effect.orDie);
          } else {
            order.push("extract");
            const stagingDir = input.args[input.args.indexOf("-C") + 1];
            if (stagingDir === undefined) return yield* Effect.die("missing tar target");
            yield* fs
              .writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n")
              .pipe(Effect.orDie);
          }
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (options.preflightStarted) yield* Deferred.succeed(options.preflightStarted, undefined);
        if (options.preflightDuration !== undefined) {
          // Like the real runner, fail once the caller's timeout elapses.
          const timeout = Duration.fromInputUnsafe(input.timeout ?? "60 seconds");
          const finished = yield* Effect.sleep(options.preflightDuration).pipe(
            Effect.timeoutOption(timeout),
          );
          if (finished._tag === "None") {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command: input.command,
              argumentCount: input.args.length,
              timeoutMs: Duration.toMillis(timeout),
            });
          }
        }
        order.push("preflight");
        // Like a release, report back the launcher protocol the server named.
        const named = input.args[input.args.indexOf("--launcher-protocol") + 1];
        preflightProtocols.push(named);
        const result =
          options.preflight === "blocked"
            ? { status: "blocked", version: "1.1.0", reason: "local update required" }
            : {
                status: "ready",
                version: "1.1.0",
                launcherProtocol: Number(named),
                migratesDatabase: options.preflightMigratesDatabase ?? true,
              };
        return {
          stdout: JSON.stringify(result),
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  const managed = options.managed ?? true;
  const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
    managed,
    protocol: managed ? (options.launcherProtocol ?? SERVICE_LAUNCHER_PROTOCOL) : undefined,
    settledOutcome: undefined,
    requestUpdate:
      options.requestUpdate ??
      (() =>
        Effect.sync(() => {
          order.push("accept");
          return "launcher-id";
        })),
    prepareTrial: () => Effect.undefined,
    reportPreparing: Effect.void,
  });
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const receipts: string[] = [];
  const updateReceipts = UpdateReceipts.UpdateReceipts.of({
    recordHandoff: (input) =>
      Effect.sync(() => {
        receipts.push(`handoff ${input.method} ${input.targetVersion} ${input.updateId ?? "-"}`);
      }),
    recordInstallFailure: (reason) =>
      Effect.sync(() => {
        receipts.push(`failed ${reason}`);
      }),
    settleAfterRestart: Effect.undefined,
    list: () => Effect.succeed([]),
  });
  const drainRef = yield* SubscriptionRef.make<UpdateDrain.DrainState>({
    holders: 0,
    peopleHolders: 0,
    admitting: 0,
  });
  const selfUpdate = yield* ServerSelfUpdate.make().pipe(
    Effect.provideService(UpdateDrain.UpdateDrain, drainRef),
    Effect.provideService(UpdateReceipts.UpdateReceipts, updateReceipts),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, launcher),
    Effect.provideService(
      DesktopAppUpdate.DesktopAppUpdate,
      options.desktopAppUpdate ?? {
        available: false,
        target: Effect.undefined,
        run: () => Effect.die("unexpected desktop app update run"),
      },
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      options.httpClient ?? releaseHttpClient(order, urls, options.beforeDownload),
    ),
    Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    // Never the real PATH or home: their `t3` launchers belong to the developer's install.
    Effect.provideService(HostProcess.Environment, options.environment ?? {}),
    Effect.provideService(HostProcess.HomeDirectory, options.homeDirectory ?? baseDir),
    Effect.provideService(ServerActivation.ServerActivation, options.activation),
    Effect.provide(
      Layer.merge(
        ServerConfig.layer({ ...config, mode: options.mode ?? "web" }),
        ManagedPolicy.layerTest(options.policy),
      ),
    ),
  );
  return {
    selfUpdate,
    order,
    receipts,
    urls,
    baseDir,
    dbPath: config.dbPath,
    preflightProtocols,
    drainRef,
  };
});

it.layer(NodeServices.layer)("server self update", (it) => {
  it.effect.each([
    { asset: "checksums", status: 504 },
    { asset: "archive", status: 503 },
    { asset: "checksums", status: 403 },
  ])("reports an HTTP $status downloading $asset and allows retry", ({ asset, status }) =>
    Effect.gen(function* () {
      let failDownload = true;
      const downloadFailed = yield* Deferred.make<void>();
      const { selfUpdate, order, baseDir } = yield* makeHarness({
        httpClient: releaseHttpClient([], []).pipe(
          HttpClient.transform((response, request) => {
            if (!failDownload || request.url.endsWith("/SHA256SUMS") !== (asset === "checksums"))
              return response;
            Deferred.doneUnsafe(downloadFailed, Effect.void);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                HttpClientRequest.get("https://user:password@cdn.example/private?token=secret"),
                new Response("private response body", { status }),
              ),
            );
          }),
        ),
      });
      const failing = yield* selfUpdate
        .update({ targetVersion: "1.1.0" })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(downloadFailed);
      // A 5xx is retried after 2, 4, then 8 seconds before the update gives up.
      yield* TestClock.adjust("14 seconds");
      const error = yield* Fiber.join(failing);
      expect(error.reason).toBe(
        `Could not prepare t3@1.1.0 while downloading the t3 release ${asset} (HTTP ${status} from cdn.example).`,
      );
      expect(order).toEqual([]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
      failDownload = false;
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["extract", "preflight", "accept"]);
    }),
  );

  // regression: #34502 a remote update never replaces the launcher, so it can be older than the server
  it.effect("names its launcher's protocol to the staged preflight, not its own", () =>
    Effect.gen(function* () {
      const { selfUpdate, preflightProtocols, baseDir } = yield* makeHarness({
        launcherProtocol: 3,
      });
      yield* TestClock.setTime(5_000);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(preflightProtocols).toEqual(["3"]);
      // That launcher holds no lock between its servers; SSH launches wait on this marker instead.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(
        JSON.parse(
          yield* fs.readFileString(path.join(baseDir, "runtime", "desktop-update-in-progress")),
        ),
      ).toEqual({ startedAt: 5_000, expiresAt: 65_000 });
    }),
  );

  // regression: #5181 make remote updates rollback-safe
  it.effect("rejects invalid versions and desktop-managed servers before staging", () =>
    Effect.gen(function* () {
      const web = yield* makeHarness();
      expect(
        (yield* web.selfUpdate.update({ targetVersion: "latest" }).pipe(Effect.flip)).reason,
      ).toBe("'latest' is not an exact t3 version.");
      const desktop = yield* makeHarness({ mode: "desktop" });
      expect(
        (yield* desktop.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
      ).toContain("desktop app");
      expect([...web.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("keeps the local CLI in place when service preflight blocks an update", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, baseDir } = yield* makeHarness({ preflight: "blocked" });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const version = "1.1.0";
      const directory = path.join(baseDir, "runtime", "versions", version);
      const entry = path.join(directory, "t3");
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(entry, "cached CLI");
      yield* fs.writeFileString(path.join(directory, ".install-complete"), version);

      const result = yield* selfUpdate.update({ targetVersion: version }).pipe(Effect.flip);
      expect(result.reason).toBe("local update required");
      expect(order).toEqual(["preflight"]);
      expect(yield* fs.readFileString(entry)).toBe("cached CLI");
    }),
  );

  it.effect("refuses every update when the managed policy turns updates off", () =>
    Effect.gen(function* () {
      const policy: ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "off" } },
      };
      const service = yield* makeHarness({ policy });
      const desktop = yield* makeHarness({
        mode: "desktop",
        policy,
        desktopAppUpdate: {
          available: true,
          notAppliedVersion: Effect.undefined,
          target: Effect.undefined,
          cancel: () => Effect.void,
          run: () => Effect.die("unexpected desktop app update run"),
          commit: () => Effect.never,
        },
      });
      for (const harness of [service, desktop]) {
        expect(
          (yield* harness.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
        ).toBe("Example Corp manages T3.CodeShip updates.");
      }
      expect([...service.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("lets a user start an update, but only to stable without nightly", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, urls } = yield* makeHarness({
        policy: {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            updates: {
              mode: "auto",
              allowNightly: false,
              feedUrl: "https://updates.example.com/t3code/",
            },
          },
        },
      });
      expect(
        (yield* selfUpdate.update({ targetVersion: "1.2.0-nightly.20261028.1" }).pipe(Effect.flip))
          .reason,
      ).toBe("Example Corp manages T3.CodeShip updates. Only stable releases can be installed.");
      expect(order).toEqual([]);
      // The mirror lists only 1.1.0's archive.
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "Example Corp's update mirror has no t3@1.2.0 for this machine.",
      );
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      // The release comes from the policy's mirror, not GitHub.
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls)
        expect(url).toMatch(/^https:\/\/updates\.example\.com\/t3code\/v1\.[12]\.0\//);
    }),
  );

  it.effect("delegates desktop-managed updates to the desktop app when available", () =>
    Effect.gen(function* () {
      const stages: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          notAppliedVersion: Effect.undefined,
          target: Effect.undefined,
          cancel: () => Effect.void,
          run: (reportProgress) =>
            reportProgress("downloading").pipe(
              Effect.andThen(reportProgress("installing")),
              Effect.as({ targetVersion: "1.2.0", method: "desktop-app" as const }),
            ),
          commit: () => Effect.never,
        },
      });
      const result = yield* selfUpdate.update({ targetVersion: "1.1.0" }, (stage) =>
        Effect.sync(() => void stages.push(stage)),
      );
      expect(result).toEqual({ targetVersion: "1.2.0", method: "desktop-app" });
      expect(stages).toEqual(["downloading", "installing"]);
      expect(order).toEqual([]);
    }),
  );

  it.effect("hands nothing to the launcher when the last check before it fails", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      const refused = yield* selfUpdate
        .update({ targetVersion: "1.1.0" }, undefined, undefined, () =>
          Effect.fail(new ServerSelfUpdateError({ reason: "a chat started background work" })),
        )
        .pipe(Effect.flip);

      expect(refused.reason).toBe("a chat started background work");
      expect(order).not.toContain("accept");
      // Not left in flight: the next update goes ahead.
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
    }),
  );

  it.effect.each([false, true] as const)(
    "tells the launcher whether the target migrates the database (%s)",
    (migratesDatabase) =>
      Effect.gen(function* () {
        const requests: Array<{ readonly migratesDatabase?: boolean }> = [];
        const { selfUpdate } = yield* makeHarness({
          preflightMigratesDatabase: migratesDatabase,
          requestUpdate: (input) =>
            Effect.sync(() => {
              requests.push(input);
              return "launcher-id";
            }),
        });
        yield* selfUpdate.update({ targetVersion: "1.1.0" });
        expect(requests.map((request) => request.migratesDatabase)).toEqual([migratesDatabase]);
      }),
  );

  it.effect("allows only one update at a time", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<string>();
      const { selfUpdate } = yield* makeHarness({
        requestUpdate: () =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(accepted))),
      });
      const first = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(requested);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.1" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
      yield* Deferred.succeed(accepted, "launcher-id");
      expect((yield* Fiber.join(first)).updateId).toBe("launcher-id");
    }),
  );

  it.effect("stages the runtime without asking the launcher to restart", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
      });
      expect(order).toEqual(["download", "extract", "preflight"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
    }),
  );

  // regression: #28198 a slow staged preflight on a loaded host no longer fails the update
  it.effect("waits for a staged preflight that takes a minute on a loaded host", () =>
    Effect.gen(function* () {
      const preflightStarted = yield* Deferred.make<void>();
      const { selfUpdate, order, receipts } = yield* makeHarness({
        preflightDuration: "60 seconds",
        preflightStarted,
      });
      const update = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(preflightStarted);
      yield* TestClock.adjust("60 seconds");
      const exit = yield* Fiber.await(update);
      expect(exit._tag === "Failure" ? String(exit.cause) : "launcher handoff").toBe(
        "launcher handoff",
      );
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect(receipts).toEqual(["handoff boot-service 1.1.0 launcher-id"]);
    }),
  );

  it.effect("keeps preparing after the progress stream closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseDownload = yield* Deferred.make<void>();
      const sawDownloading = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const { selfUpdate, order, baseDir } = yield* makeHarness({
        beforeDownload: Deferred.await(releaseDownload),
        requestUpdate: () =>
          Effect.sync(() => {
            order.push("accept");
          }).pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.as("launcher-id")),
      });

      const consumed = yield* ServerSelfUpdate.updateProgressStream(selfUpdate, {
        targetVersion: "1.1.0",
      }).pipe(
        Stream.tap((event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Deferred.succeed(sawDownloading, undefined)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );

      yield* Deferred.await(sawDownloading);
      yield* Fiber.interrupt(consumed);
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );

      yield* Deferred.succeed(releaseDownload, undefined);
      yield* Deferred.await(accepted);
      // Wait for the detached prepare fiber's marker write before scoped cleanup deletes runtime/.
      const markerPath = path.join(baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE);
      yield* Effect.repeat(fs.exists(markerPath), { until: Boolean });
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
    }),
  );

  it.effect("pre-stages via prepare and activates without redownloading or re-preflighting", () =>
    Effect.gen(function* () {
      const stages: string[] = [];
      const { selfUpdate, order } = yield* makeHarness();

      const prepared = yield* selfUpdate.prepare({ targetVersion: "1.1.0" }, (stage) =>
        Effect.sync(() => void stages.push(`prepare:${stage}`)),
      );
      expect(prepared.targetVersion).toBe("1.1.0");
      expect(order).toEqual(["download", "extract", "preflight"]);
      expect(stages).toEqual(["prepare:downloading"]);

      // A second prepare for the same version hits the in-memory staged cache immediately.
      const cached = yield* selfUpdate.prepare({ targetVersion: "1.1.0" });
      expect(cached).toEqual(prepared);
      expect(order).toEqual(["download", "extract", "preflight"]);

      // Activating hands off directly without redownloading or rerunning preflight.
      const result = yield* selfUpdate.activatePrepared(prepared, (stage) =>
        Effect.sync(() => void stages.push(`activate:${stage}`)),
      );
      expect(result).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
        updateId: "launcher-id",
      });
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect(stages).toEqual(["prepare:downloading", "activate:installing"]);
    }),
  );

  it.effect(
    "reuses a prepared runtime from update and resets inFlight when beforeHandoff fails",
    () =>
      Effect.gen(function* () {
        const { selfUpdate, order } = yield* makeHarness();
        const prepared = yield* selfUpdate.prepare({ targetVersion: "1.1.0" });
        expect(order).toEqual(["download", "extract", "preflight"]);

        const refused = yield* selfUpdate
          .activatePrepared(prepared, undefined, undefined, () =>
            Effect.fail(new ServerSelfUpdateError({ reason: "a chat is answering" })),
          )
          .pipe(Effect.flip);
        expect(refused.reason).toBe("a chat is answering");
        expect(order).toEqual(["download", "extract", "preflight"]);

        // inFlight was reset, and update reuses the staged runtime without redownloading.
        const result = yield* selfUpdate.update({ targetVersion: "1.1.0" });
        expect(result.updateId).toBe("launcher-id");
        expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      }),
  );

  it.effect(
    "keeps UpdateDrain held server-side after boot-service handoff even after a client drain closes",
    () =>
      Effect.gen(function* () {
        const { selfUpdate, drainRef } = yield* makeHarness();
        const clientDrainScope = yield* Scope.make();
        yield* UpdateDrain.drainUntilClosed("everything").pipe(
          Scope.provide(clientDrainScope),
          Effect.provideService(UpdateDrain.UpdateDrain, drainRef),
        );
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(1);

        const result = yield* selfUpdate.update({ targetVersion: "1.1.0" });
        expect(result.method).toBe("boot-service");
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(2);

        // Closing the client drain stream after complete must leave UpdateDrain held.
        yield* Scope.close(clientDrainScope, Exit.void);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(1);
        expect(yield* UpdateDrain.isDrainingRef(drainRef)).toBe(true);

        // Bounded release if the launcher never stops this process.
        yield* TestClock.adjust(ServerSelfUpdate.SELF_UPDATE_HANDOFF_DRAIN_LIMIT);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(0);
        expect(yield* UpdateDrain.isDrainingRef(drainRef)).toBe(false);
      }),
  );

  it.effect(
    "commitDesktopUpdate holds UpdateDrain even when onHandoffAccepted is omitted and commit blocks",
    () =>
      Effect.gen(function* () {
        const handoffAccepted = yield* Deferred.make<void>();
        const { selfUpdate, drainRef } = yield* makeHarness({
          mode: "desktop",
          desktopAppUpdate: {
            available: true,
            run: () => Effect.die("unexpected desktop run"),
            notAppliedVersion: Effect.undefined,
            target: Effect.undefined,
            cancel: () => Effect.void,
            commit: (_requestId, onHandoffAccepted) =>
              Effect.gen(function* () {
                if (onHandoffAccepted !== undefined) {
                  yield* onHandoffAccepted();
                }
                yield* Deferred.succeed(handoffAccepted, undefined);
                // Matches DesktopAppUpdate.commit: waits until Electron exits the server or reports failure.
                return yield* Effect.never;
              }),
          },
        });
        const clientDrainScope = yield* Scope.make();
        yield* UpdateDrain.drainUntilClosed("everything").pipe(
          Scope.provide(clientDrainScope),
          Effect.provideService(UpdateDrain.UpdateDrain, drainRef),
        );
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(1);

        // Mirrors ws.ts server.commitDesktopUpdate RPC (onHandoffAccepted === undefined).
        const commitFiber = yield* selfUpdate.commitDesktopUpdate("req-1").pipe(Effect.forkChild);
        yield* Deferred.await(handoffAccepted);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(2);

        // Closing the client drain stream and disconnecting the RPC fiber must keep UpdateDrain held.
        yield* Scope.close(clientDrainScope, Exit.void);
        yield* Fiber.interrupt(commitFiber);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(1);
        expect(yield* UpdateDrain.isDrainingRef(drainRef)).toBe(true);

        // Bounded release if Electron never exits the server.
        yield* TestClock.adjust(ServerSelfUpdate.SELF_UPDATE_HANDOFF_DRAIN_LIMIT);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(0);
        expect(yield* UpdateDrain.isDrainingRef(drainRef)).toBe(false);
      }),
  );

  it.effect(
    "commitDesktopUpdate releases the post-handoff drain hold immediately when desktop install fails",
    () =>
      Effect.gen(function* () {
        const handoffAccepted = yield* Deferred.make<void>();
        const failInstall = yield* Deferred.make<void>();
        const { selfUpdate, drainRef, receipts } = yield* makeHarness({
          mode: "desktop",
          desktopAppUpdate: {
            available: true,
            run: () => Effect.die("unexpected desktop run"),
            notAppliedVersion: Effect.undefined,
            target: Effect.undefined,
            cancel: () => Effect.void,
            commit: (_requestId, onHandoffAccepted) =>
              Effect.gen(function* () {
                if (onHandoffAccepted !== undefined) {
                  yield* onHandoffAccepted();
                }
                yield* Deferred.succeed(handoffAccepted, undefined);
                yield* Deferred.await(failInstall);
                return yield* new ServerSelfUpdateError({ reason: "install failed" });
              }),
          },
        });

        const commitFiber = yield* selfUpdate
          .commitDesktopUpdate("req-fail")
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(handoffAccepted);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(1);

        yield* Deferred.succeed(failInstall, undefined);
        const error = yield* Fiber.join(commitFiber);
        expect(error.reason).toBe("install failed");
        expect(receipts).toEqual(["handoff desktop-app unknown -", "failed install failed"]);
        expect((yield* SubscriptionRef.get(drainRef)).holders).toBe(0);
        expect(yield* UpdateDrain.isDrainingRef(drainRef)).toBe(false);
      }),
  );

  it.effect(
    "prepare rejects while an update is already inFlight even when targetVersion is cached",
    () =>
      Effect.gen(function* () {
        const { selfUpdate, order } = yield* makeHarness();
        yield* selfUpdate.prepare({ targetVersion: "1.1.0" });
        expect(order).toEqual(["download", "extract", "preflight"]);

        // Accept an update so inFlight remains true until shutdown.
        yield* selfUpdate.update({ targetVersion: "1.1.0" });
        expect(
          (yield* selfUpdate.prepare({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
        ).toBe("A server update is already in progress.");
      }),
  );

  it.effect(
    "invalidates the cached prepared runtime when its binary disappears or database migrations advance",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { selfUpdate, order, dbPath } = yield* makeHarness();
        const prepared = yield* selfUpdate.prepare({ targetVersion: "1.1.0" });
        expect(order).toEqual(["download", "extract", "preflight"]);

        // Removing the staged runtime directory invalidates the cache and forces re-staging.
        yield* fs.remove(path.dirname(prepared.runtimePath), { recursive: true });
        yield* selfUpdate.prepare({ targetVersion: "1.1.0" });
        expect(order).toEqual([
          "download",
          "extract",
          "preflight",
          "download",
          "extract",
          "preflight",
        ]);

        // Advancing databaseMigrationHead invalidates the cached preflight result.
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(
            "CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY);",
          );
          db.exec("INSERT INTO effect_sql_migrations (migration_id) VALUES (999);");
        } finally {
          db.close();
        }
        yield* selfUpdate.prepare({ targetVersion: "1.1.0" });
        expect(order.filter((step) => step === "preflight")).toHaveLength(3);
      }),
  );
});

/** An `lsof` listing in which no process runs a pinned runtime. */

/** Completed runtimes whose sentinels date from the epoch, so a prune a day later may remove them. */
const writeSettledRuntimes = Effect.fn("test.write_settled_runtimes")(function* (
  versionsDir: string,
  versions: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const version of versions) {
    const directory = path.join(versionsDir, version);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(path.join(directory, "t3"), "");
    const sentinel = path.join(directory, ".install-complete");
    yield* fs.writeFileString(sentinel, `${version}\n`);
    yield* fs.utimes(sentinel, 0, 0);
  }
});

it.layer(NodeServices.layer)("moving launchers when a self-update activates", (it) => {
  const replacedVersion = "0.0.1";
  const newerVersion = "9999.0.0";

  // regression: AB#7122 a self-updated service left `t3` on the replaced runtime
  // POSIX launchers on a colon-separated PATH; Windows uses `t3.cmd` shims.
  it.effect.skipIf(isWindowsHost)(
    "moves every launcher on the replaced runtime once committed, then prunes that runtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launchers-on-update-" });
        const pathBin = path.join(tempDir, "bin");
        const newerBin = path.join(tempDir, "newer-bin");
        const environment = { PATH: [newerBin, pathBin].join(":") };
        const activated = yield* Deferred.make<void>();
        // Activation runs on the fiber of the work parked behind it, so awaiting that fiber
        // waits for exactly that work.
        const parked: Array<Fiber.Fiber<unknown, unknown>> = [];
        const { baseDir } = yield* makeHarness({
          activation: Effect.fiber.pipe(
            Effect.tap((fiber) => Effect.sync(() => parked.push(fiber))),
            Effect.andThen(Deferred.await(activated)),
          ),
          environment,
          homeDirectory: tempDir,
          // Prune reads the process list from `lsof` here, not from the host's /proc.
          platform: "darwin",
        });
        const versionsDir = path.join(baseDir, "runtime", "versions");
        const runtimeEntry = (version: string) => path.join(versionsDir, version, "t3");
        yield* writeSettledRuntimes(versionsDir, [
          replacedVersion,
          packageJson.version,
          newerVersion,
        ]);
        const homeAlias = path.join(tempDir, "home-alias");
        yield* linkDirectory(baseDir, homeAlias);
        // Off PATH, so only the install script's records name these.
        const recordedLauncher = path.join(tempDir, "opt", "t3");
        const aliasLauncher = path.join(tempDir, "alias-bin", "t3");
        const pathLauncher = path.join(pathBin, "t3");
        const newerLauncher = path.join(newerBin, "t3");
        const launchers = [recordedLauncher, aliasLauncher, pathLauncher, newerLauncher];
        for (const launcher of launchers) {
          yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        }
        yield* fs.symlink(runtimeEntry(replacedVersion), recordedLauncher);
        // Prune resolves this one into the home; so must the move.
        yield* fs.symlink(
          path.join(homeAlias, "runtime", "versions", replacedVersion, "t3"),
          aliasLauncher,
        );
        yield* fs.writeFileString(
          pathLauncher,
          posixLauncherScript(runtimeEntry(replacedVersion)),
          { mode: 0o755 },
        );
        // Someone moved this one past the service; the service never moves it back.
        yield* fs.symlink(runtimeEntry(newerVersion), newerLauncher);
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${recordedLauncher}\n${aliasLauncher}\n`,
        );
        yield* TestClock.setTime(24 * 60 * 60 * 1000);
        const readLaunchers = Effect.forEach(launchers, (launcher) =>
          fs.readLink(launcher).pipe(
            Effect.catch(() =>
              readPosixLauncherTarget(launcher).pipe(
                Effect.filterOrElse(
                  (target): target is string => target !== undefined,
                  () => Effect.die("missing launcher target"),
                ),
              ),
            ),
            Effect.flatMap(fs.realPath),
          ),
        );
        const replaced = yield* fs.realPath(runtimeEntry(replacedVersion));
        const committed = yield* fs.realPath(runtimeEntry(packageJson.version));
        const newer = yield* fs.realPath(runtimeEntry(newerVersion));

        expect(yield* readLaunchers).toEqual([replaced, replaced, replaced, newer]);
        yield* Deferred.succeed(activated, undefined);
        yield* Fiber.awaitAll(parked);

        expect(yield* readLaunchers).toEqual([committed, committed, committed, newer]);
        expect((yield* fs.readDirectory(versionsDir)).toSorted()).toEqual(
          [packageJson.version, newerVersion].toSorted(),
        );
      }),
  );
});

it.layer(NodeServices.layer)("pruning runtimes on start", (it) => {
  const staleVersion = "0.0.1";

  const pruneOnStart = Effect.fn("test.prune_on_start")(function* (input: {
    readonly executable: "own runtime" | "elsewhere";
    readonly managed?: boolean;
    readonly symlinkedHome?: boolean;
    readonly servicePlistStarts?: string;
    readonly servicePlistProgram?: (ctx: {
      readonly baseDir: string;
      readonly realHome: string;
      readonly tempDir: string;
    }) => Effect.Effect<string>;
    readonly servicePlistThroughLink?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-on-start-" });
    const realHome = path.join(tempDir, "home");
    const baseDir = input.symlinkedHome ? path.join(tempDir, "linked-home") : realHome;
    const versionsDir = path.join(baseDir, "runtime", "versions");
    yield* TestClock.setTime(24 * 60 * 60 * 1000);
    yield* writeSettledRuntimes(path.join(realHome, "runtime", "versions"), [
      staleVersion,
      packageJson.version,
    ]);
    if (input.symlinkedHome) yield* linkDirectory(realHome, baseDir);
    const userHome = path.join(tempDir, "user");
    if (input.servicePlistStarts !== undefined || input.servicePlistProgram !== undefined) {
      const agentsDir = path.join(userHome, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const programHome = input.servicePlistThroughLink
        ? path.join(tempDir, "alias-home")
        : baseDir;
      if (input.servicePlistThroughLink) yield* linkDirectory(realHome, programHome);
      const program =
        input.servicePlistProgram !== undefined
          ? yield* input.servicePlistProgram({ baseDir, realHome, tempDir })
          : path.join(programHome, "runtime", "versions", input.servicePlistStarts!, "t3");
      yield* fs.writeFileString(
        path.join(agentsDir, "com.t3tools.t3code.service.plist"),
        `<plist><dict>\n<key>ProgramArguments</key>\n<array>\n<string>${program}</string>\n<string>__service-launcher</string>\n</array>\n</dict></plist>\n`,
      );
    }
    // Like `process.execPath`, the running runtime is reported by its real path.
    const executablePath =
      input.executable === "own runtime"
        ? yield* fs.realPath(path.join(versionsDir, packageJson.version, "t3"))
        : "/usr/local/bin/node";
    const removed = yield* ServerSelfUpdate.pruneRuntimesOnStart({
      baseDir,
      managed: input.managed ?? false,
    }).pipe(
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.HomeDirectory, userHome),
      Effect.provideService(ProcessRunner.ProcessRunner, otherProcesses),
    );
    return { removed, remaining: (yield* fs.readDirectory(versionsDir)).toSorted() };
  });

  // The SSH launcher runs `t3 serve` straight from the pinned runtime, with no boot service.
  it.effect("prunes for a server started from its home's pinned runtime", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "own runtime" });
      expect(removed).toEqual([staleVersion]);
      expect(remaining).toEqual([packageJson.version]);
    }),
  );

  it.effect("recognizes its runtime through a symlinked T3 home", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "own runtime", symlinkedHome: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  it.effect("prunes for a boot-service server wherever it runs from", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "elsewhere", managed: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  // In-place updates move the active version but leave the launch agent on the launcher's runtime.
  it.effect.each([
    { name: "", throughLink: false },
    { name: " through a symlinked T3 home", throughLink: true },
  ])("keeps the runtime a stopped service's launch agent starts$name", ({ throughLink }) =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({
        executable: "own runtime",
        servicePlistStarts: staleVersion,
        servicePlistThroughLink: throughLink,
      });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
    }),
  );

  it.effect.skipIf(isWindowsHost)(
    "keeps the runtime a stopped service's launch agent reaches through runtime/current",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { removed, remaining } = yield* pruneOnStart({
          executable: "own runtime",
          servicePlistProgram: ({ baseDir }) =>
            Effect.promise(() =>
              pointServiceCurrentRuntime(baseDir, staleVersion, { targetPlatform: "darwin" }),
            ).pipe(Effect.as(serviceCurrentEntryPath(baseDir, "darwin", path))),
        });
        expect(removed).toEqual([]);
        expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
      }),
  );

  it.effect.skipIf(isWindowsHost)(
    "keeps the runtime a stopped service's launch agent reaches through a POSIX launcher script",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { removed, remaining } = yield* pruneOnStart({
          executable: "own runtime",
          servicePlistProgram: ({ realHome, tempDir }) =>
            Effect.gen(function* () {
              const launcher = path.join(tempDir, "bin", "t3");
              yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
              yield* fs.writeFileString(
                launcher,
                posixLauncherScript(path.join(realHome, "runtime", "versions", staleVersion, "t3")),
                { mode: 0o755 },
              );
              return launcher;
            }).pipe(Effect.orDie),
        });
        expect(removed).toEqual([]);
        expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
      }),
  );

  it.effect("leaves runtimes alone for an unmanaged server started elsewhere", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "elsewhere" });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
    }),
  );
});

it.layer(NodeServices.layer)("reconciling legacy service units after commit", (it) => {
  // regression: AB#7590 an existing Windows launcher's lock prevents delegation, so the newly
  // committed server must migrate and re-register the legacy task immediately on activation.
  it.effect(
    "migrates and re-registers a legacy Windows Task Scheduler unit on first in-app update",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-win-task-" });
        const baseDir = path.join(tempDir, "home");
        const localAppData = path.join(tempDir, "AppData", "Local");
        const unitPath = path.join(localAppData, "t3code", "t3code-task.xml");
        const committedVersion = packageJson.version;
        const versionDir = path.join(baseDir, "runtime", "versions", committedVersion);
        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.writeFileString(path.join(versionDir, "t3.exe"), "committed-exe");
        yield* fs.writeFileString(
          path.join(versionDir, ".install-complete"),
          `${committedVersion}\n`,
        );
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: committedVersion,
            update: {
              id: "u-win",
              fromVersion: "0.0.1",
              targetVersion: committedVersion,
              status: "committed",
            },
          }),
        );
        yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
        const legacyXml = renderBootServiceTask(
          {
            program: [path.join(versionDir, "t3.exe"), "__service-launcher"],
            baseDir,
            logPath: path.join(baseDir, "userdata", "logs", "boot-service.log"),
            unitPath,
          },
          {
            userId: "PC\\theo",
            homeDir: tempDir,
            conhostPath: "C:\\Windows\\System32\\conhost.exe",
          },
        );
        yield* fs.writeFile(unitPath, encodeServiceTask(legacyXml));

        let registeredXml = legacyXml;
        let probeCalls = 0;
        const schtasksCalls: Array<ReadonlyArray<string>> = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.gen(function* () {
              if (input.env?.[SERVICE_LAUNCHER_PROBE_ENV] === "1") {
                probeCalls += 1;
                return {
                  stdout: `${SERVICE_LAUNCHER_PROBE_OK}\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              schtasksCalls.push(input.args);
              if (input.args[0] === "/Query") {
                return {
                  stdout: registeredXml,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              if (input.args[0] === "/Create") {
                const xmlIndex = input.args.indexOf("/XML");
                const xmlFile = input.args[xmlIndex + 1];
                if (xmlFile !== undefined) {
                  registeredXml = decodeServiceUnit(yield* fs.readFile(xmlFile));
                }
              }
              return {
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }).pipe(Effect.orDie),
        });

        yield* ServerSelfUpdate.reconcileBootServiceUnitOnStart({
          baseDir,
          version: committedVersion,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
          Effect.provideService(HostProcess.Environment, {
            LOCALAPPDATA: localAppData,
            USERDOMAIN: "PC",
            USERNAME: "theo",
            windir: "C:\\Windows",
          }),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
        );

        const expectedProgram = serviceCurrentEntryPath(baseDir, "win32", path);
        const diskXml = decodeServiceUnit(yield* fs.readFile(unitPath));
        expect(bootServiceProgramOf(diskXml)).toBe(expectedProgram);
        expect(diskXml).not.toContain("versions");
        expect(bootServiceProgramOf(registeredXml)).toBe(expectedProgram);
        expect(probeCalls).toBe(1);
        expect(schtasksCalls.some((args) => args[0] === "/Create")).toBe(true);
        expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe(
          committedVersion,
        );
        expect(yield* fs.exists(unitReloadPendingPath(baseDir, path))).toBe(false);
      }),
  );

  it.effect("preserves a failed-launcher fallback when the committed server activates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-failed-" });
      const baseDir = path.join(tempDir, "home");
      const userHome = path.join(tempDir, "user");
      const committedVersion = packageJson.version;
      const fallbackVersion = "0.0.1";
      const entryName = isWindowsHost ? "t3.exe" : "t3";
      for (const version of [fallbackVersion, committedVersion]) {
        const versionDir = path.join(baseDir, "runtime", "versions", version);
        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.writeFileString(path.join(versionDir, entryName), version);
        yield* fs.writeFileString(path.join(versionDir, ".install-complete"), `${version}\n`);
      }
      yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, fallbackVersion));
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", SERVICE_STATE_FILE),
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: committedVersion,
          update: {
            id: "u-failed-launcher",
            fromVersion: fallbackVersion,
            targetVersion: committedVersion,
            status: "committed",
          },
        }),
      );
      yield* fs.writeFileString(failedLauncherPath(baseDir, path), `${committedVersion}\n`);

      const agentsDir = path.join(userHome, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const unitPath = path.join(agentsDir, "com.t3tools.t3code.service.plist");
      yield* fs.writeFileString(
        unitPath,
        renderBootServicePlist(
          {
            program: [serviceCurrentEntryPath(baseDir, "darwin", path), "__service-launcher"],
            baseDir,
            logPath: path.join(baseDir, "userdata", "logs", "boot-service.log"),
            unitPath,
          },
          { homeDir: userHome, environmentPath: "" },
        ),
      );

      yield* ServerSelfUpdate.reconcileBootServiceUnitOnStart({
        baseDir,
        version: committedVersion,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, userHome),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () => Effect.die("no subprocess expected"),
          }),
        ),
      );

      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe(fallbackVersion);
    }),
  );

  it.effect.skipIf(isWindowsHost)(
    "retains .unit-reload-pending on macOS launchd so pruning protects the manager-loaded launcher until restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-darwin-" });
        const baseDir = path.join(tempDir, "home");
        const userHome = path.join(tempDir, "user");
        const committedVersion = packageJson.version;
        const oldVersion = "0.0.1";
        yield* TestClock.setTime(24 * 60 * 60 * 1_000);
        for (const version of [oldVersion, committedVersion]) {
          const versionDir = path.join(baseDir, "runtime", "versions", version);
          yield* fs.makeDirectory(versionDir, { recursive: true });
          yield* fs.writeFileString(path.join(versionDir, "t3"), version);
          const sentinel = path.join(versionDir, ".install-complete");
          yield* fs.writeFileString(sentinel, `${version}\n`);
          yield* fs.utimes(sentinel, 0, 0);
        }
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: committedVersion,
            update: {
              id: "u-darwin",
              fromVersion: oldVersion,
              targetVersion: committedVersion,
              status: "committed",
            },
          }),
        );
        const agentsDir = path.join(userHome, "Library", "LaunchAgents");
        yield* fs.makeDirectory(agentsDir, { recursive: true });
        const unitPath = path.join(agentsDir, "com.t3tools.t3code.service.plist");
        const legacyProgram = path.join(baseDir, "runtime", "versions", oldVersion, "t3");
        const legacyVersionDir = path.join(baseDir, "runtime", "versions", oldVersion);
        yield* fs.writeFileString(
          unitPath,
          renderBootServicePlist(
            {
              program: [legacyProgram, "__service-launcher"],
              baseDir,
              logPath: path.join(baseDir, "userdata", "logs", "boot-service.log"),
              unitPath,
            },
            { homeDir: userHome, environmentPath: `/usr/bin:${legacyVersionDir}:/bin` },
          ),
        );

        const darwinRunner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.succeed({
              stdout:
                input.env?.[SERVICE_LAUNCHER_PROBE_ENV] === "1"
                  ? `${SERVICE_LAUNCHER_PROBE_OK}\n`
                  : "p1\nftxt\nn/sbin/launchd\n",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        });

        yield* ServerSelfUpdate.reconcileBootServiceUnitOnStart({
          baseDir,
          version: committedVersion,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.HomeDirectory, userHome),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(ProcessRunner.ProcessRunner, darwinRunner),
        );

        const migratedPlist = yield* fs.readFileString(unitPath);
        expect(bootServiceProgramOf(migratedPlist)).toBe(
          serviceCurrentEntryPath(baseDir, "darwin", path),
        );
        expect(migratedPlist).toContain(
          `<key>PATH</key>\n    <string>/usr/bin:${path.join(baseDir, "runtime", "current")}:/bin</string>`,
        );
        expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
          pending: true,
          programs: [legacyProgram, legacyVersionDir],
          suspendPrune: false,
          clearOnStableStart: true,
        });

        // Pruning immediately after migration must keep 0.0.1 while launchd still holds it loaded.
        const removed = yield* ServerSelfUpdate.pruneRuntimesOnStart({
          baseDir,
          managed: true,
        }).pipe(
          Effect.provideService(HostProcess.ExecutablePath, "/usr/local/bin/node"),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, userHome),
          Effect.provideService(ProcessRunner.ProcessRunner, darwinRunner),
        );
        expect(removed).toEqual([]);
        expect(yield* fs.exists(path.join(baseDir, "runtime", "versions", oldVersion))).toBe(true);
      }),
  );

  it.effect.skipIf(isWindowsHost)(
    "never publishes an unprobed launcher on activation for either stable or legacy units",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-probe-gate-" });
        const baseDir = path.join(tempDir, "home");
        const userHome = path.join(tempDir, "user");
        const committedVersion = packageJson.version;
        const oldVersion = "0.0.1";
        for (const version of [oldVersion, committedVersion]) {
          const versionDir = path.join(baseDir, "runtime", "versions", version);
          yield* fs.makeDirectory(versionDir, { recursive: true });
          yield* fs.writeFileString(path.join(versionDir, "t3"), version);
          yield* fs.writeFileString(path.join(versionDir, ".install-complete"), `${version}\n`);
        }
        yield* Effect.promise(() =>
          pointServiceCurrentRuntime(baseDir, oldVersion, { targetPlatform: "darwin" }),
        );
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: committedVersion,
            update: {
              id: "u-probe-gate",
              fromVersion: oldVersion,
              targetVersion: committedVersion,
              status: "committed",
            },
          }),
        );
        const agentsDir = path.join(userHome, "Library", "LaunchAgents");
        yield* fs.makeDirectory(agentsDir, { recursive: true });
        const unitPath = path.join(agentsDir, "com.t3tools.t3code.service.plist");

        // 1. Already-stable unit: server activation leaves publication strictly to the launcher.
        yield* fs.writeFileString(
          unitPath,
          renderBootServicePlist(
            {
              program: [serviceCurrentEntryPath(baseDir, "darwin", path), "__service-launcher"],
              baseDir,
              logPath: path.join(baseDir, "userdata", "logs", "boot-service.log"),
              unitPath,
            },
            { homeDir: userHome, environmentPath: "" },
          ),
        );
        yield* ServerSelfUpdate.reconcileBootServiceUnitOnStart({
          baseDir,
          version: committedVersion,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.HomeDirectory, userHome),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: () => Effect.die("already-stable unit must not run subprocesses on activation"),
            }),
          ),
        );
        expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe(oldVersion);

        // 2. Legacy unit whose committed launcher fails its probe: never publish or rewrite unit, and record .failed-launcher.
        const legacyProgram = path.join(baseDir, "runtime", "versions", oldVersion, "t3");
        const legacyPlist = renderBootServicePlist(
          {
            program: [legacyProgram, "__service-launcher"],
            baseDir,
            logPath: path.join(baseDir, "userdata", "logs", "boot-service.log"),
            unitPath,
          },
          { homeDir: userHome, environmentPath: "" },
        );
        yield* fs.writeFileString(unitPath, legacyPlist);
        let probeCalls = 0;
        yield* ServerSelfUpdate.reconcileBootServiceUnitOnStart({
          baseDir,
          version: committedVersion,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.HomeDirectory, userHome),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: (input) => {
                if (input.env?.[SERVICE_LAUNCHER_PROBE_ENV] === "1") probeCalls += 1;
                return Effect.succeed({
                  stdout: "",
                  stderr: "boom",
                  code: ChildProcessSpawner.ExitCode(1),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                });
              },
            }),
          ),
        );
        expect(probeCalls).toBe(1);
        expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe(oldVersion);
        expect(yield* fs.readFileString(unitPath)).toBe(legacyPlist);
        expect(yield* Effect.promise(() => readFailedLauncherRecord(baseDir))).toEqual({
          failedVersion: committedVersion,
          fallbackVersion: oldVersion,
        });
      }),
  );

  it.effect(
    "retries interrupted Windows legacy task registration on the next activation without touching install markers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-win-retry-" });
        const baseDir = path.join(tempDir, "home");
        const localAppData = path.join(tempDir, "AppData", "Local");
        const unitPath = path.join(localAppData, "t3code", "t3code-task.xml");
        const committedVersion = packageJson.version;
        const versionDir = path.join(baseDir, "runtime", "versions", committedVersion);
        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.writeFileString(path.join(versionDir, "t3.exe"), "committed-exe");
        yield* fs.writeFileString(
          path.join(versionDir, ".install-complete"),
          `${committedVersion}\n`,
        );
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: committedVersion,
            update: {
              id: "u-win-retry",
              fromVersion: "0.0.1",
              targetVersion: committedVersion,
              status: "committed",
            },
          }),
        );
        yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
        const legacyXml = renderBootServiceTask(
          {
            program: [path.join(versionDir, "t3.exe"), "__service-launcher"],
            baseDir,
            logPath: path.join(baseDir, "userdata", "logs", "boot-service.log"),
            unitPath,
          },
          {
            userId: "PC\\theo",
            homeDir: tempDir,
            conhostPath: "C:\\Windows\\System32\\conhost.exe",
          },
        );
        yield* fs.writeFile(unitPath, encodeServiceTask(legacyXml));

        let registeredXml = legacyXml;
        let createAttempts = 0;
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.gen(function* () {
              if (input.env?.[SERVICE_LAUNCHER_PROBE_ENV] === "1") {
                return {
                  stdout: `${SERVICE_LAUNCHER_PROBE_OK}\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              if (input.args[0] === "/Query") {
                return {
                  stdout: registeredXml,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              if (input.args[0] === "/Create") {
                createAttempts += 1;
                if (createAttempts === 1) {
                  return {
                    stdout: "",
                    stderr: "transient schtasks failure",
                    code: ChildProcessSpawner.ExitCode(1),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  };
                }
                const xmlIndex = input.args.indexOf("/XML");
                const xmlFile = input.args[xmlIndex + 1];
                if (xmlFile !== undefined) {
                  registeredXml = decodeServiceUnit(yield* fs.readFile(xmlFile));
                }
              }
              return {
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }).pipe(Effect.orDie),
        });
        const envLayer = {
          LOCALAPPDATA: localAppData,
          USERDOMAIN: "PC",
          USERNAME: "theo",
          windir: "C:\\Windows",
        };
        const runReconcile = () =>
          ServerSelfUpdate.reconcileBootServiceUnitOnStart({
            baseDir,
            version: committedVersion,
          }).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, envLayer),
            Effect.provideService(ProcessRunner.ProcessRunner, runner),
          );

        // First activation rewrites XML to runtime/current/t3.exe, then fails /Create, leaving clearOnStableStart=true.
        yield* runReconcile();
        expect(createAttempts).toBe(1);
        expect(bootServiceProgramOf(registeredXml)).toContain("versions");
        expect(
          (yield* Effect.promise(() => readUnitReloadPending(baseDir))).clearOnStableStart,
        ).toBe(true);

        // Second activation sees the incomplete compatibility migration and retries /Create, clearing the marker.
        yield* runReconcile();
        expect(createAttempts).toBe(2);
        expect(bootServiceProgramOf(registeredXml)).toBe(
          serviceCurrentEntryPath(baseDir, "win32", path),
        );
        expect((yield* Effect.promise(() => readUnitReloadPending(baseDir))).pending).toBe(false);

        // A pending marker recorded by bootService.install() (clearOnStableStart=false) is NOT touched on activation.
        yield* Effect.promise(() =>
          recordUnitReloadPending(baseDir, [path.join(versionDir, "t3.exe")], {
            clearOnStableStart: false,
          }),
        );
        yield* runReconcile();
        expect(createAttempts).toBe(2);
        expect((yield* Effect.promise(() => readUnitReloadPending(baseDir))).pending).toBe(true);
      }),
  );
});

it("a host crosses tracks only to a release that knows its whole database", () => {
  const cross = (
    serverVersion: string,
    targetVersion: string,
    targetDatabaseMigration: number | undefined,
    databaseMigration = 72,
  ) =>
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion,
      targetVersion,
      targetDatabaseMigration,
      databaseMigration: () => databaseMigration,
    });
  const nightly = "0.1.4-nightly.20261027.3796";

  expect(cross(nightly, "0.1.4", 72)).toBeNull();
  // Another client moved this host to a newer Nightly after the switch was planned.
  expect(cross(nightly, "0.1.4", 72, 73)).toContain("does not support yet");
  expect(cross(nightly, "0.1.4", undefined)).toContain("Cannot confirm");
  // A Stable tag can carry a migration the latest Nightly lacks.
  expect(cross("0.1.4", nightly, 72, 73)).toContain("does not support yet");
  expect(cross("0.1.3", "0.1.4", undefined)).toBeNull();
  // A database that exists but cannot be read proves nothing.
  expect(
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion: nightly,
      targetVersion: "0.1.4",
      targetDatabaseMigration: 72,
      databaseMigration: () => undefined,
    }),
  ).toContain("Cannot confirm");
});
