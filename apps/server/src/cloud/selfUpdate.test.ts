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
import * as Schema from "effect/Schema";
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
import { posixLauncherScript, readPosixLauncherTarget } from "./pinnedRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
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
  readonly backupPrecondition?: typeof ServerSelfUpdate.DatabaseBackupPrecondition.Service;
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
    recordPreInstallFailure: (input) =>
      Effect.sync(() => {
        receipts.push(`pre-install-failed ${input.method} ${input.targetVersion} ${input.reason}`);
      }),
    recordHold: (input) =>
      Effect.sync(() => {
        receipts.push(`held ${input.method} ${input.targetVersion} ${input.reason}`);
        return true;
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
    Effect.provideService(
      ServerSelfUpdate.DatabaseBackupPrecondition,
      options.backupPrecondition ?? ServerSelfUpdate.DatabaseBackupPrecondition.defaultValue(),
    ),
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

  it.effect(
    "checks the database backup precondition before handing off a migrating update and skips non-migrating ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const migrating = yield* makeHarness({ preflightMigratesDatabase: true });
        yield* fs.makeDirectory(path.dirname(migrating.dbPath), { recursive: true });
        // Invalid SQLite page size with WAL header markers makes the WAL pin fail deterministically.
        const corruptWalHeader = Buffer.alloc(4096);
        corruptWalHeader.write("SQLite format 3\0", 0, "latin1");
        corruptWalHeader.set([0, 3, 2, 2], 16);
        yield* fs.writeFile(migrating.dbPath, corruptWalHeader);

        const prepareFailure = yield* migrating.selfUpdate
          .prepare({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(prepareFailure.preInstallFailureCode).toBe("db-pin-failed");
        expect(prepareFailure.reason).toContain("db-pin-failed");
        expect(prepareFailure.reason).not.toContain(migrating.baseDir);
        expect(prepareFailure.reason).not.toContain(migrating.dbPath);
        expect(prepareFailure.reason).not.toContain("at ");
        expect(prepareFailure.reason).not.toContain("Node.js");
        expect(migrating.order).toEqual(["download", "extract", "preflight"]);
        expect((yield* SubscriptionRef.get(migrating.drainRef)).holders).toBe(0);

        const stageOnlyFailure = yield* migrating.selfUpdate
          .update({ targetVersion: "1.1.0", stageOnly: true })
          .pipe(Effect.flip);
        expect(stageOnlyFailure.preInstallFailureCode).toBe("db-pin-failed");
        expect(stageOnlyFailure.reason).not.toContain(migrating.dbPath);
        expect(migrating.order).not.toContain("accept");

        const updateFailure = yield* migrating.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(updateFailure.preInstallFailureCode).toBe("db-pin-failed");
        expect(updateFailure.reason).toContain("db-pin-failed");
        expect(migrating.order).not.toContain("accept");
        expect((yield* SubscriptionRef.get(migrating.drainRef)).holders).toBe(0);

        const launcherSpaceRejected = yield* makeHarness({
          preflightMigratesDatabase: true,
          requestUpdate: () =>
            Effect.fail(
              new ServiceLauncherClient.ServiceLauncherRejectedError({
                targetVersion: "1.1.0",
                reason:
                  "Not enough free disk space to back up the database before updating: 10.5 GB needed, 8.0 GB free. Free up disk space and try again. The server was not stopped.",
                code: "db-backup-space",
                neededFreeBytes: 11_274_289_152,
              }),
            ),
        });
        const launcherSpaceFailure = yield* launcherSpaceRejected.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(launcherSpaceFailure.preInstallFailureCode).toBe("db-backup-space");
        expect(launcherSpaceFailure.neededFreeBytes).toBe(11_274_289_152);

        const launcherCheckFailed = yield* makeHarness({
          preflightMigratesDatabase: true,
          requestUpdate: () =>
            Effect.fail(
              new ServiceLauncherClient.ServiceLauncherRejectedError({
                targetVersion: "1.1.0",
                reason:
                  "Could not check that the database backup fits before updating: EACCES: permission denied, stat '/secret/host/path'. The server was not stopped.",
                code: "db-backup-failed",
              }),
            ),
        });
        const launcherCheckError = yield* launcherCheckFailed.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(launcherCheckError.preInstallFailureCode).toBe("db-backup-failed");
        expect(launcherCheckError.reason).not.toContain("/secret/host/path");

        const legacySpaceRejected = yield* makeHarness({
          preflightMigratesDatabase: true,
          launcherProtocol: 3,
          requestUpdate: () =>
            Effect.fail(
              new ServiceLauncherClient.ServiceLauncherRejectedError({
                targetVersion: "1.1.0",
                reason:
                  "Not enough free disk space to back up the database before updating: 10.5 GB needed, 8.0 GB free. Free up disk space and try again. The server was not stopped.",
              }),
            ),
        });
        const legacySpaceError = yield* legacySpaceRejected.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(legacySpaceError.preInstallFailureCode).toBe("db-backup-space");
        expect(legacySpaceError.neededFreeBytes).toBe(Math.ceil(10.55 * 1024 ** 3));

        const legacyCheckFailed = yield* makeHarness({
          preflightMigratesDatabase: true,
          launcherProtocol: 3,
          requestUpdate: () =>
            Effect.fail(
              new ServiceLauncherClient.ServiceLauncherRejectedError({
                targetVersion: "1.1.0",
                reason:
                  "Could not check that the database backup fits before updating: EACCES: permission denied, stat '/secret/host/path'. The server was not stopped.",
              }),
            ),
        });
        const legacyCheckError = yield* legacyCheckFailed.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(legacyCheckError.preInstallFailureCode).toBe("db-backup-failed");

        const untypedStateWriteRejected = yield* makeHarness({
          preflightMigratesDatabase: true,
          requestUpdate: () =>
            Effect.fail(
              new ServiceLauncherClient.ServiceLauncherRejectedError({
                targetVersion: "1.1.0",
                reason: "EACCES: permission denied, open '/secret/host/runtime/service-state.json'",
              }),
            ),
        });
        const untypedStateWriteError = yield* untypedStateWriteRejected.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(untypedStateWriteError.preInstallFailureCode).toBeUndefined();
        expect(untypedStateWriteError.reason).toBe(
          "The service launcher rejected the server update request. The server was not stopped.",
        );

        const encodeRpcError = Schema.encodeEffect(Schema.toCodecJson(ServerSelfUpdateError));
        for (const rpcError of [
          prepareFailure,
          stageOnlyFailure,
          updateFailure,
          launcherCheckError,
          legacyCheckError,
          untypedStateWriteError,
        ]) {
          const encoded = yield* encodeRpcError(rpcError);
          if (typeof encoded !== "object" || encoded === null || Array.isArray(encoded)) {
            return yield* Effect.die("expected encoded RPC error object");
          }
          const wire = JSON.stringify(encoded);
          expect("cause" in encoded).toBe(false);
          expect(wire).not.toContain("/secret/host");
          expect(wire).not.toContain(migrating.baseDir);
          expect(wire).not.toContain(migrating.dbPath);
          expect(wire).not.toMatch(/\n\s*at /);
          expect(wire).not.toContain("Node.js");
        }

        const fullDisk = yield* makeHarness({
          preflightMigratesDatabase: true,
          backupPrecondition: () =>
            Effect.succeed({
              code: "db-backup-space",
              reason:
                "Not enough free disk space to back up the database before updating: 10.5 GB needed, 8.0 GB free.",
              neededFreeBytes: 11_274_289_152,
            }),
        });
        const spaceFailure = yield* fullDisk.selfUpdate
          .prepare({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(spaceFailure.preInstallFailureCode).toBe("db-backup-space");
        expect(spaceFailure.neededFreeBytes).toBe(11_274_289_152);
        expect(fullDisk.order).not.toContain("accept");

        const nonMigrating = yield* makeHarness({ preflightMigratesDatabase: false });
        yield* fs.makeDirectory(path.dirname(nonMigrating.dbPath), { recursive: true });
        yield* fs.writeFile(nonMigrating.dbPath, corruptWalHeader);
        const prepared = yield* nonMigrating.selfUpdate.prepare({ targetVersion: "1.1.0" });
        expect(prepared.migratesDatabase).toBe(false);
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
    if (input.servicePlistStarts !== undefined) {
      const agentsDir = path.join(userHome, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const programHome = input.servicePlistThroughLink
        ? path.join(tempDir, "alias-home")
        : baseDir;
      if (input.servicePlistThroughLink) yield* linkDirectory(realHome, programHome);
      const program = path.join(programHome, "runtime", "versions", input.servicePlistStarts, "t3");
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

  it.effect("leaves runtimes alone for an unmanaged server started elsewhere", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "elsewhere" });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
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
