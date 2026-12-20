import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
// @effect-diagnostics-next-line nodeBuiltinImport:off - observes the children the launcher spawns with Node built-ins.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - models the service manager reading disk through the launcher's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Scope from "effect/Scope";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as BootService from "./cloud/bootService.ts";
import {
  bootServiceProgramOf,
  renderBootServicePlist,
  renderBootServiceTask,
  renderBootServiceUnit,
} from "./cloud/bootService.ts";
import { prunePinnedRuntimes } from "./cloud/pinnedRuntime.ts";
import {
  readCurrentUpdatePending,
  readServiceCurrentVersion,
  readUnitReloadPending,
  reconcileInstalledServiceUnit,
  serviceCurrentEntryPath,
  unitReloadPendingPath,
} from "./cloud/serviceCurrentRuntime.ts";
import * as ProcessRunner from "./processRunner.ts";
import {
  databaseBackupBlocker,
  Launcher,
  main,
  readServiceEnvironment,
  type BackupSpaceProbe,
  readServiceState,
  registerServiceTask,
  runningLauncherVersion,
  serviceLauncherIsRunning,
  serviceLauncherIsServing,
  serviceLauncherLockPath,
  stateDirOwned,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  compareExactServiceVersions,
  decodeServiceState,
  isExactServiceVersion,
  decodeServiceUnit,
  disabledServiceTask,
  SERVER_EXIT_FILE,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);
const spawnListeners = vi.hoisted(() => new Set<(child: NodeChildProcess.ChildProcess) => void>());

const failRm = vi.hoisted(() => ({ path: undefined as string | undefined }));

const slowRm = vi.hoisted(() => ({
  path: undefined as string | undefined,
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const rm: typeof actual.rm = async (path, options) => {
    if (path === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return path === failRm.path
      ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
      : actual.rm(path, options);
  };
  return { ...actual, rm };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnedChildren.push(child);
    for (const listener of spawnListeners) listener(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

const writeSparseFile = (filePath: string, size: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, "");
    yield* fileSystem.truncate(filePath, size);
  });

it("accepts only exact semantic versions", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3-0", "1.2.3+001"]) {
    assert.isTrue(isExactServiceVersion(version), version);
  }
  for (const version of ["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+."]) {
    assert.isFalse(isExactServiceVersion(version), version);
  }
});

it("orders exact semantic versions without treating build metadata as precedence", () => {
  assert.equal(compareExactServiceVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareExactServiceVersions("1.2.4", "1.2.3"), 1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.1", "2.0.0-alpha.2"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.2", "2.0.0-alpha.beta"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha-beta", "2.0.0-alpha-alpha"), 1);
  assert.equal(compareExactServiceVersions("2.0.0", "2.0.0-rc.1"), 1);
  assert.equal(compareExactServiceVersions("2.0.0+one", "2.0.0+two"), 0);
});

it("rejects contradictory service state", () => {
  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "0.0.31",
      update: {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.32",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-3",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-2",
        fromVersion: "1.0.0",
        targetVersion: "0.9.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );
});

const unitPlan = (root: string, version: string) => ({
  program: [`${root}/runtime/versions/${version}/t3`, "__service-launcher"],
  baseDir: root,
  logPath: `${root}/logs/boot-service.log`,
  unitPath: `${root}/unit/t3code.service`,
});

const stableUnitPlan = (root: string) => ({
  program: [`${root}/runtime/current/t3`, "__service-launcher"],
  baseDir: root,
  logPath: `${root}/logs/boot-service.log`,
  unitPath: `${root}/unit/t3code.service`,
});

const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
) =>
  Effect.gen(function* () {
    const entryPath = path.join(versionDir, "t3");
    yield* fs.makeDirectory(versionDir, { recursive: true });
    yield* fs.writeFileString(entryPath, `#!${process.execPath}\n${childSource}`);
    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
    );
    return entryPath;
  });

const runLauncher = async (root: string) => {
  vi.stubEnv("T3CODE_HOME", root);
  try {
    await main();
  } finally {
    vi.unstubAllEnvs();
  }
};

const fakeServiceUnit = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  version: string,
  render = renderBootServiceUnit,
) =>
  Effect.gen(function* () {
    const plan = unitPlan(root, version);
    yield* fs.makeDirectory(path.dirname(plan.unitPath), { recursive: true });
    const contents = render(plan);
    yield* fs.writeFileString(plan.unitPath, contents);
    const unit = {
      path: plan.unitPath,
      reloads: 0,
      loadedContents: contents,
      failReload: false,
      reload: async () => {
        unit.reloads += 1;
        if (unit.failReload) throw new Error("daemon-reload failed");
        unit.loadedContents = await NodeFSP.readFile(unit.path, "utf8");
      },
    };
    return unit;
  });

it.layer(NodeServices.layer)("service state persistence", (it) => {
  // The Windows runtime is t3.exe; a shebang script cannot stand in for it there.
  const fakeRuntimeIt = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");
  // `it.effect.skipIf` has no `.each`, so expand the table by hand: a Windows host then reports
  // every row as skipped instead of silently registering none.
  const fakeRuntimeEach =
    <T>(rows: ReadonlyArray<T>) =>
    <E>(
      name: string,
      run: (row: T) => Effect.Effect<void, E, NodeServices.NodeServices | Scope.Scope>,
    ) => {
      for (const row of rows) {
        const title = name
          .replace(/\$(\w+)/g, (_, key: string) => String((row as Record<string, unknown>)[key]))
          .replace("%s", String(row));
        fakeRuntimeIt(title, () => run(row));
      }
    };

  fakeRuntimeEach([
    "startup",
    "log write fails",
    "home probe error",
    "database probe error",
    "pending update",
    "update handoff",
    "trial exit",
    "failed trial start",
    "stop",
  ] as const)("waits for disk recovery during %s without losing the update lifecycle", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-disk-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      let backupPath = path.join(root, "runtime", "db-backup", "disk-update");
      const pending = {
        id: "disk-update",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: databasePath,
        status: "pending" as const,
      };
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
const fs = require("node:fs");
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  if (context.childVersion !== context.update.targetVersion) throw new Error("wrong trial version");
  if (fs.readFileSync(${JSON.stringify(path.dirname(backupPath))} + "/" + context.update.id + "/database", "utf8") !== "before trial") {
    throw new Error("missing original backup");
  }
  if (${JSON.stringify(scenario)} === "trial exit") {
    fs.writeFileSync(context.update.dbPath, "migrated");
    process.on("message", () => process.exit(1));
    process.send("migrated");
  } else {
    process.send({ type: "prepared", updateId: context.update.id });
    process.on("message", (message) => {
      if (message.type === "committed") process.send("ready");
    });
  }
} else if (${JSON.stringify(scenario)} === "update handoff" && context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-accepted") process.send("exiting");
    if (message === "exit") process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
} else {
  process.send("ready");
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          ...([
            "startup",
            "log write fails",
            "home probe error",
            "database probe error",
            "update handoff",
            "stop",
          ].includes(scenario)
            ? {}
            : { update: pending }),
        }),
      );
      let low = [
        "startup",
        "log write fails",
        "home probe error",
        "database probe error",
        "pending update",
        "stop",
      ].includes(scenario);
      let recovered = false;
      const blocked = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const probing = Promise.withResolvers<void>();
      const capacityResult = Promise.withResolvers<void>();
      const actualStatfs = NodeFSP.statfs;
      const stats = yield* Effect.promise(() => actualStatfs(root));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          const capacity = vi.spyOn(NodeFSP, "statfs").mockImplementation(async (directory) => {
            if (scenario === "stop" && directory === root) {
              probing.resolve();
              await capacityResult.promise;
            }
            if (
              (scenario === "home probe error" && directory === root) ||
              (scenario === "database probe error" && directory === path.dirname(databasePath))
            ) {
              throw new Error("statfs unavailable");
            }
            if (scenario === "failed trial start" && !recovered && NodeFS.existsSync(backupPath))
              low = true;
            return { ...stats, bavail: low ? 0 : 1024 ** 4, bsize: 1 };
          });
          const log = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Waiting for free space")) {
              blocked.resolve();
              if (scenario === "log write fails") {
                throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
              }
            }
            return true;
          });
          const listener = (child: NodeChildProcess.ChildProcess) =>
            void child.on("message", (message) => {
              if (message === "ready") ready.resolve();
              if (message === "migrated" || message === "exiting") {
                low = true;
                child.send("exit");
              }
            });
          spawnListeners.add(listener);
          return { capacity, log, listener };
        }),
        ({ capacity, log, listener }) =>
          Effect.sync(() => {
            capacity.mockRestore();
            log.mockRestore();
            spawnListeners.delete(listener);
            vi.useRealTimers();
          }),
      );
      const beforeSpawns = spawnedChildren.length;
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      if (scenario === "stop") {
        yield* Effect.promise(() => probing.promise);
        const stopping = launcher.stop("SIGTERM");
        capacityResult.resolve();
        yield* Effect.promise(() => stopping);
        yield* Effect.promise(() => running);
        assert.equal(spawnedChildren.length, beforeSpawns);
        assert.equal(vi.getTimerCount(), 0);
        return;
      }
      yield* Effect.promise(() => Promise.race([blocked.promise, ready.promise, running]));
      assert.equal(
        spawnedChildren.length - beforeSpawns,
        ["trial exit", "update handoff"].includes(scenario) ? 1 : 0,
      );
      if (scenario === "update handoff") {
        const state = yield* Effect.promise(() => readServiceState(statePath));
        backupPath = path.join(root, "runtime", "db-backup", state.update!.id);
      }
      assert.equal(
        yield* fs.exists(backupPath),
        scenario === "trial exit" || scenario === "failed trial start",
      );
      if (scenario === "trial exit")
        assert.equal(yield* fs.readFileString(databasePath), "migrated");
      if (scenario === "failed trial start") {
        yield* fs.remove(path.join(root, "runtime", "versions", "1.1.0"), { recursive: true });
      }
      low = false;
      recovered = true;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() => Promise.race([ready.promise, running]));
      // Stopping drains the queue, including the backup drop that follows the "committed" reply.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(
        state.activeVersion,
        ["pending update", "update handoff"].includes(scenario) ? "1.1.0" : "1.0.0",
      );
      assert.equal(
        state.update?.status,
        {
          startup: undefined,
          "log write fails": undefined,
          "home probe error": undefined,
          "database probe error": undefined,
          "pending update": "committed",
          "update handoff": "committed",
          "trial exit": "rolled-back",
          "failed trial start": "failed",
        }[scenario],
      );
      assert.equal(yield* fs.readFileString(databasePath), "before trial");
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  it.effect(
    "loads optional service.env literally without changing inherited or managed variables",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-env-" });
        const inherited = Object.freeze({
          PATH: "inherited-path",
          T3CODE_HOME: root,
          T3_BOOT_SERVICE_UNIT: "managed-unit",
          T3_SERVICE_LAUNCHER_CONTEXT: "managed-context",
          T3CODE_PORT: "ambient",
        });
        assert.deepEqual(
          yield* Effect.promise(() => readServiceEnvironment(root, inherited)),
          inherited,
        );
        yield* fs.writeFileString(
          path.join(root, SERVICE_ENV_FILE),
          [
            "# service configuration",
            "export T3CODE_PORT=1234 # inline comment",
            'T3CODE_TOKEN="literal $HOME ${USER} $(whoami) # token"',
            'MULTILINE="first\nsecond"',
            "EMPTY=",
            "PATH=/bad",
            "Path=/bad",
            "T3CODE_HOME=/bad",
            "t3code_home=/bad",
            "T3_BOOT_SERVICE_UNIT=bad",
            "t3_boot_service_unit=bad",
            "T3_SERVICE_LAUNCHER_CONTEXT=bad",
            "t3_service_launcher_context=bad",
            "T3_SERVICE_LAUNCHER_DELEGATE=1",
          ].join("\n"),
        );
        assert.deepEqual(yield* Effect.promise(() => readServiceEnvironment(root, inherited)), {
          ...inherited,
          T3CODE_PORT: "1234",
          T3CODE_TOKEN: "literal $HOME ${USER} $(whoami) # token",
          MULTILINE: "first\nsecond",
          EMPTY: "",
        });
      }),
  );

  it.effect("registers its task again without enabling one the CLI disabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-task-" });
      const unitPath = path.join(root, "t3code-task.xml");
      const unit = renderBootServiceTask(unitPlan(root, "1.1.0"), {
        userId: "PC\\theo",
        homeDir: "C:\\Users\\theo",
        conhostPath: "C:\\Windows\\System32\\conhost.exe",
      });
      yield* fs.writeFileString(unitPath, unit);
      // Task Scheduler's copy: `t3 doctor` disabled it to keep the service stopped.
      let task = disabledServiceTask(unit.replace("1.1.0", "1.0.0"));
      const schtasks = async (...args: ReadonlyArray<string>) => {
        if (args[0] === "/Create") task = decodeServiceUnit(await NodeFSP.readFile(args[2] ?? ""));
        return { stdout: task };
      };

      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, disabledServiceTask(unit));
      assert.deepEqual(yield* fs.readDirectory(root), ["t3code-task.xml"]);

      task = unit.replace("1.1.0", "1.0.0");
      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, unit);
    }),
  );

  fakeRuntimeIt("finds its unit through the manager's environment, not service.env", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-unit-" });
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const render = (version: string) =>
        renderBootServicePlist(unitPlan(root, version), { homeDir: home, environmentPath: "" });
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(unitPath, render("1.0.0"));
      // The server may run with another HOME; the launch agent still lives in the manager's.
      yield* fs.writeFileString(path.join(root, SERVICE_ENV_FILE), "HOME=/elsewhere\n");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          },
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.equal(
        yield* fs.readFileString(unitPath),
        renderBootServicePlist(stableUnitPlan(root), { homeDir: home, environmentPath: "" }),
      );
      assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.1.0");
      assert.deepEqual(yield* Effect.promise(() => readUnitReloadPending(root)), {
        pending: true,
        programs: [path.join(root, "runtime", "versions", "1.0.0", "t3")],
        suspendPrune: false,
        clearOnStableStart: true,
      });

      // Verify real symlink invocation through `main()` uses `process.argv0` to clear `.unit-reload-pending`
      // only once the manager boots `runtime/current/t3`, not while still starting `versions/1.0.0/t3`.
      const legacyExec = path.join(root, "runtime", "versions", "1.0.0", "t3");
      const currentExec = serviceCurrentEntryPath(root, "darwin", path);
      yield* fs.makeDirectory(path.dirname(legacyExec), { recursive: true });
      yield* fs.symlink(process.execPath, legacyExec);
      const runnerModule = path.resolve(import.meta.dirname, "serviceLauncher.ts");
      const invokeVia = (executable: string) =>
        new Promise<void>((resolve) => {
          NodeChildProcess.execFile(
            executable,
            [
              "-e",
              `import(${JSON.stringify(runnerModule)}).then((m) => m.main({ baseDir: ${JSON.stringify(root)}, serviceUnit: "t3code.plist" })).catch(() => process.exit(0));`,
            ],
            { env: { ...process.env, HOME: home, T3CODE_HOME: root } },
            () => resolve(),
          );
        });
      // Started from legacy `versions/1.0.0/t3`: `process.argv0` is NOT `runtime/current/t3`, so marker stays pending.
      yield* Effect.promise(() => invokeVia(legacyExec));
      assert.isTrue((yield* Effect.promise(() => readUnitReloadPending(root))).pending);

      // Started through `runtime/current/t3`: `process.argv0` matches the stable path and clears the marker.
      const v110Exec = path.join(root, "runtime", "versions", "1.1.0", "t3");
      const v110Backup = `${v110Exec}.fake`;
      yield* fs.rename(v110Exec, v110Backup);
      yield* fs.symlink(process.execPath, v110Exec);
      try {
        yield* Effect.promise(() => invokeVia(currentExec));
      } finally {
        yield* fs.remove(v110Exec, { force: true });
        yield* fs.rename(v110Backup, v110Exec);
      }
      assert.isFalse((yield* Effect.promise(() => readUnitReloadPending(root))).pending);
    }),
  );

  fakeRuntimeIt(
    "repoints the systemd unit the manager loads when environment.d moves XDG_CONFIG_HOME",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-xdg-" });
        const home = path.join(root, "home");
        const managerUnitDir = path.join(home, ".config", "systemd", "user");
        const unitPath = path.join(managerUnitDir, "t3code.service");
        const render = (version: string) =>
          renderBootServiceUnit({ ...unitPlan(root, version), unitPath });
        const renderStable = () => renderBootServiceUnit({ ...stableUnitPlan(root), unitPath });
        yield* fs.makeDirectory(managerUnitDir, { recursive: true });
        yield* fs.writeFileString(unitPath, render("1.0.0"));
        // Fake manager: busctl reports the unit search path, systemctl reloads.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const unitPathJson = JSON.stringify({
          type: "as",
          data: [`${managerUnitDir}.control`, managerUnitDir, "/usr/lib/systemd/user"],
        });
        yield* fs.writeFileString(
          path.join(bin, "busctl"),
          `#!/bin/sh\nprintf '%s\\n' '${unitPathJson}'\n`,
        );
        yield* fs.writeFileString(
          path.join(bin, "systemctl"),
          `#!/bin/sh\n[ "$*" = "--user daemon-reload" ] && echo reload >> '${path.join(root, "reloads")}'\n`,
        );
        yield* fs.chmod(path.join(bin, "busctl"), 0o755);
        yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "process.exit(0);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(path.join(root, "runtime", "service-state.json"), {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        vi.stubEnv("PATH", bin);
        vi.stubEnv("HOME", home);
        // environment.d changes what services inherit, not where the manager reads units.
        vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "service-config"));
        vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.service");

        yield* Effect.promise(() =>
          expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
        );

        assert.equal(yield* fs.readFileString(unitPath), renderStable());
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.1.0");
        assert.equal(yield* fs.readFileString(path.join(root, "reloads")), "reload\n");
      }),
  );

  fakeRuntimeIt("keeps the service manager's append log bounded when it starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-log-" });
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const plan = unitPlan(root, "1.0.0");
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        renderBootServicePlist(plan, { homeDir: home, environmentPath: "" }),
      );
      const oversized = 64 * 1024 * 1024;
      yield* fs.makeDirectory(path.dirname(plan.logPath), { recursive: true });
      yield* fs.writeFileString(plan.logPath, "");
      yield* fs.truncate(plan.logPath, oversized);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      const { size } = yield* fs.stat(plan.logPath);
      expect(Number(size)).toBeLessThan(oversized);
    }),
  );

  fakeRuntimeIt("adopts a legacy install record without rewriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-migrate-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const activeVersion = "0.0.43-nightly.20260919.1962+build.1";
      const versionDir = path.join(root, "runtime", "versions", activeVersion);
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      const legacyContents = `{ "protocol": 2, "activeVersion": "${activeVersion}" }`;
      yield* fs.writeFileString(statePath, legacyContents);
      const restartPending = path.join(root, "runtime", ".restart-pending");
      yield* fs.writeFileString(restartPending, `${activeVersion}\n`);

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
      assert.isFalse(yield* fs.exists(restartPending));
      assert.equal(yield* fs.readFileString(statePath), legacyContents);
    }),
  );

  fakeRuntimeIt("starts the runtime in a T3 home whose name ends in a space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const root = path.join(parent, "T3 data ");
      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      yield* fs.writeFileString(
        path.join(root, "runtime", "service-state.json"),
        JSON.stringify({ protocol: 4, activeVersion: "1.0.0" }),
      );

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
    }),
  );

  it.effect("refuses non-install legacy documents without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-reject-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      const legacy = { protocol: 2, activeVersion: "1.0.0" };
      const childCount = spawnedChildren.length;
      for (const contents of [
        JSON.stringify({
          ...legacy,
          update: {
            id: "u",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: "/tmp/state.sqlite",
            status: "pending",
          },
        }),
        JSON.stringify({ ...legacy, update: null }),
        JSON.stringify({ ...legacy, extra: true }),
        JSON.stringify({ ...legacy, protocol: 1 }),
        JSON.stringify({ ...legacy, protocol: 5 }),
        JSON.stringify({ ...legacy, activeVersion: "latest" }),
        "{ invalid JSON",
      ]) {
        yield* fs.writeFileString(statePath, contents);
        yield* Effect.promise(() =>
          expect(runLauncher(root)).rejects.toThrow("Service state is invalid or unsupported."),
        );
        assert.equal(yield* fs.readFileString(statePath), contents);
        assert.equal(spawnedChildren.length, childCount);
      }
    }),
  );

  it.effect("refuses a legacy state whose runtime is missing without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-layout-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const contents = '{ "protocol": 2, "activeVersion": "1.0.0" }';
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* fs.writeFileString(statePath, contents);
      const childCount = spawnedChildren.length;

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow(
          "Selected t3@1.0.0 runtime is missing or incomplete.",
        ),
      );
      assert.equal(yield* fs.readFileString(statePath), contents);
      assert.equal(spawnedChildren.length, childCount);
    }),
  );

  fakeRuntimeIt("a fresh launcher clears a restart deferred by t3 update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-restart-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const restartPending = path.join(root, "runtime", SERVICE_RESTART_PENDING_FILE);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const run = () =>
        Effect.gen(function* () {
          const launcher = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
          );
          const running = launcher.run();
          yield* Effect.promise(() => launcher.stop("SIGTERM"));
          yield* Effect.promise(() => running);
        });

      yield* fs.writeFileString(restartPending, "1.0.1\n");
      yield* run();
      assert.isTrue(yield* fs.exists(restartPending));

      yield* fs.writeFileString(restartPending, "1.0.0\n");
      yield* run();
      assert.isFalse(yield* fs.exists(restartPending));
    }),
  );

  /**
   * The service runs 1.1.0 under a 1.0.0 launcher, or with `trialServer` it runs 1.0.0 with an
   * update to 1.1.0 pending, served by that body. Each release's launcher runs its body.
   */
  const launcherHandOff = (
    launchers: Readonly<Record<string, string>>,
    options: { readonly environment?: NodeJS.ProcessEnv; readonly trialServer?: string } = {},
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = options.environment ?? process.env;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-handoff-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      for (const [version, newLauncher] of Object.entries(launchers)) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          [
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            'if (process.argv[2] === "serve") {',
            `  ${options.trialServer ?? `process.send("served:${version}"); setInterval(() => {}, 1_000);`}`,
            "} else {",
            `  ${newLauncher}`,
            "}",
            "",
          ].join("\n"),
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(
          statePath,
          options.trialServer === undefined
            ? { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.1.0" }
            : {
                protocol: SERVICE_LAUNCHER_PROTOCOL,
                activeVersion: "1.0.0",
                update: {
                  id: "update-1",
                  fromVersion: "1.0.0",
                  targetVersion: "1.1.0",
                  dbPath: path.join(root, "userdata", "state.sqlite"),
                  migratesDatabase: false,
                  status: "pending",
                },
              },
        ),
      );
      const served = Promise.withResolvers<string>();
      const listener = (child: NodeChildProcess.ChildProcess) =>
        void child.on("message", (message) => {
          if (typeof message === "string" && message.startsWith("served:")) {
            served.resolve(message.slice("served:".length));
          }
        });
      spawnListeners.add(listener);
      yield* Effect.addFinalizer(() => Effect.sync(() => spawnListeners.delete(listener)));
      // A service manager restart starts a fresh launcher on the state the last one left.
      const relaunch = async () => {
        const launcher = new Launcher(root, await readServiceState(statePath), {
          environment,
          launcherVersion: "1.0.0",
        });
        return { launcher, running: launcher.run() };
      };
      const ranPath = (version: string) =>
        path.join(root, "runtime", "versions", version, "delegate-ran");
      return {
        fs,
        root,
        ranPath,
        served: served.promise,
        relaunch,
        ...(yield* Effect.promise(relaunch)),
      };
    });

  const recordRun =
    'fs.writeFileSync(path.join(__dirname, "delegate-ran"), process.env.T3_SERVICE_LAUNCHER_DELEGATE ?? "");';
  const moveServiceTo = (version: string) =>
    `fs.writeFileSync(path.join(__dirname, "..", "..", "service-state.json"), ${JSON.stringify(
      JSON.stringify({ protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: version }),
    )});`;

  const probeThenRun = (runBody: string) =>
    [
      'if (process.env.T3_SERVICE_LAUNCHER_PROBE === "1") {',
      '  process.stdout.write("service-launcher-probe-ok\\n");',
      "} else {",
      `  ${runBody}`,
      "}",
    ].join("\n");

  fakeRuntimeIt("hands the service to the active release's launcher as its delegate", () =>
    Effect.gen(function* () {
      const { fs, ranPath, running } = yield* launcherHandOff({ "1.1.0": probeThenRun(recordRun) });
      assert.equal(yield* Effect.promise(() => running), "stopped");
      assert.equal(yield* fs.readFileString(ranPath("1.1.0")), "1");
    }),
  );

  fakeRuntimeIt("a delegate hands the service back instead of starting a launcher under it", () =>
    Effect.gen(function* () {
      const { fs, ranPath, running } = yield* launcherHandOff(
        { "1.1.0": probeThenRun(recordRun) },
        { environment: { ...process.env, T3_SERVICE_LAUNCHER_DELEGATE: "1" } },
      );
      assert.equal(yield* Effect.promise(() => running), "handed-back");
      assert.isFalse(yield* fs.exists(ranPath("1.1.0")));
    }),
  );

  fakeRuntimeIt("starts the newer launcher when its delegate hands the service back", () =>
    Effect.gen(function* () {
      const { fs, ranPath, running } = yield* launcherHandOff({
        "1.1.0": probeThenRun(
          `if (process.env.T3_SERVICE_LAUNCHER_DELEGATE === "1") { ${moveServiceTo("1.2.0")} process.exit(75); }`,
        ),
        "1.2.0": probeThenRun(recordRun),
      });
      assert.equal(yield* Effect.promise(() => running), "stopped");
      assert.equal(yield* fs.readFileString(ranPath("1.2.0")), "1");
    }),
  );

  fakeRuntimeIt(
    "keeps the old launcher running the service when the new launcher fails its probe",
    () =>
      Effect.gen(function* () {
        const { root, launcher, served, running } = yield* launcherHandOff({
          "1.1.0": "process.exit(1);",
        });
        assert.equal(yield* Effect.promise(() => served), "1.1.0");
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.0.0");
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
      }),
  );

  fakeRuntimeIt(
    "restarts the service when the new launcher fails, then keeps the old launcher for that release",
    () =>
      Effect.gen(function* () {
        const { fs, root, ranPath, served, relaunch, running } = yield* launcherHandOff({
          "1.1.0": probeThenRun(`${recordRun} process.exit(1);`),
        });
        // Serving here would mean the launcher resumed beside processes the failed one may have left.
        // "stopped" exits 0, which also ends a released parent launcher instead of resuming it.
        const firstRun = yield* Effect.promise(() =>
          Promise.race([running, served.then((version) => `served:${version}`)]),
        );
        assert.equal(firstRun, "stopped");
        // The parent points runtime/current back at itself so the manager restart does not boot 1.1.0.
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.0.0");
        yield* fs.remove(ranPath("1.1.0"));

        const restarted = yield* Effect.promise(relaunch);
        assert.equal(yield* Effect.promise(() => served), "1.1.0");
        assert.isFalse(yield* fs.exists(ranPath("1.1.0")));
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.0.0");
        yield* Effect.promise(() => restarted.launcher.stop("SIGTERM"));
        yield* Effect.promise(() => restarted.running);
      }),
  );

  fakeRuntimeIt(
    "stops instead of handing over when a stop arrives while the committed server stops",
    () =>
      Effect.gen(function* () {
        const terminating = Promise.withResolvers<NodeChildProcess.ChildProcess>();
        const listener = (child: NodeChildProcess.ChildProcess) =>
          void child.on("message", (message) => {
            if (message === "terminating") terminating.resolve(child);
          });
        spawnListeners.add(listener);
        yield* Effect.addFinalizer(() => Effect.sync(() => spawnListeners.delete(listener)));
        const { fs, ranPath, launcher, running } = yield* launcherHandOff(
          { "1.1.0": probeThenRun(recordRun) },
          {
            trialServer: [
              "const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);",
              'process.on("SIGTERM", () => process.send("terminating"));',
              'process.on("message", (message) => { if (message === "exit") process.exit(0); });',
              'process.send({ type: "prepared", updateId: context.update.id });',
              "setInterval(() => {}, 1_000);",
            ].join(" "),
          },
        );
        const server = yield* Effect.promise(() => terminating.promise);
        const stopped = launcher.stop("SIGTERM");
        server.send("exit");
        assert.equal(yield* Effect.promise(() => running), "stopped");
        yield* Effect.promise(() => stopped);
        assert.isFalse(yield* fs.exists(ranPath("1.1.0")));
      }),
  );

  fakeRuntimeEach([
    { unitVersion: "1.0.0", replacement: "an intentional downgrade" },
    { unitVersion: "1.2.0", replacement: "another T3 home" },
  ])(
    "recovers a rolled-back update with unit $unitVersion and preserves $replacement",
    ({ unitVersion, replacement }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-repoint-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        if (unitVersion === "1.2.0") {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", "1.2.0"),
            "setInterval(() => {}, 1_000);\n",
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.1.0",
              targetVersion: "1.2.0",
              status: "rolled-back",
            },
          }),
        );
        const unit = yield* fakeServiceUnit(fs, path, root, unitVersion);
        // Even when the legacy unit named a newer existing version, migrate the unit to the stable
        // launcher path while preserving that newer version in runtime/current.
        const expected = renderBootServiceUnit(stableUnitPlan(root));
        const expectedCurrentVersion = unitVersion === "1.2.0" ? "1.2.0" : "1.1.0";
        const createLauncher = Effect.gen(function* () {
          return new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)), {
            serviceUnit: unit,
          });
        });
        const run = (launcher: Launcher) =>
          Effect.gen(function* () {
            const running = launcher.run();
            yield* Effect.promise(() => launcher.stop("SIGTERM"));
            yield* Effect.promise(() => running);
          });

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(
          yield* Effect.promise(() => readServiceCurrentVersion(root)),
          expectedCurrentVersion,
        );

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(
          yield* Effect.promise(() => readServiceCurrentVersion(root)),
          expectedCurrentVersion,
        );

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-2",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        const staleLauncher = yield* createLauncher;
        // A local install can replace the selection or service owner without stopping this launcher.
        const selectedRoot =
          replacement === "another T3 home" ? path.join(root, "other-home") : root;
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(selectedRoot, "runtime", "versions", "1.0.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        const selectedStatePath = path.join(selectedRoot, "runtime", "service-state.json");
        yield* Effect.promise(() =>
          writeServiceState(selectedStatePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const selectedUnit = renderBootServiceUnit({
          ...unitPlan(selectedRoot, "1.0.0"),
          unitPath: unit.path,
        });
        yield* fs.writeFileString(unit.path, selectedUnit);
        yield* Effect.promise(() => unit.reload());
        const oldHomeState = yield* fs.readFileString(statePath);
        const selectedState = yield* fs.readFileString(selectedStatePath);

        yield* run(staleLauncher);
        assert.equal(yield* fs.readFileString(statePath), oldHomeState);
        assert.equal(yield* fs.readFileString(selectedStatePath), selectedState);
        assert.equal(yield* fs.readFileString(unit.path), selectedUnit, replacement);
        assert.equal(unit.loadedContents, selectedUnit, replacement);
      }),
  );

  fakeRuntimeIt("repoints a unit that names this T3 home through a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-alias-" });
      const alias = path.join(root, "alias");
      yield* fs.symlink(root, alias);
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          },
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, alias, "1.0.0");
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(stableUnitPlan(alias)),
      );
      assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.1.0");
    }),
  );

  fakeRuntimeIt(
    "migrates a legacy versioned unit on startup without an update record and warns on custom ExecStart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-startup-migrate-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
          }),
        );
        const unit = yield* fakeServiceUnit(fs, path, root, "1.0.0");
        const runOnce = () =>
          Effect.gen(function* () {
            const launcher = new Launcher(
              root,
              yield* Effect.promise(() => readServiceState(statePath)),
              { serviceUnit: unit },
            );
            const running = launcher.run();
            yield* Effect.promise(() => launcher.stop("SIGTERM"));
            yield* Effect.promise(() => running);
          });

        yield* runOnce();
        const stableExpected = renderBootServiceUnit(stableUnitPlan(root));
        assert.equal(yield* fs.readFileString(unit.path), stableExpected);
        assert.equal(unit.loadedContents, stableExpected);
        assert.equal(unit.reloads, 1);
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.1.0");

        // Subsequent startups with a stable unit need no rewrite or reload.
        yield* runOnce();
        assert.equal(unit.reloads, 1);

        // A legacy unit naming a missing/pruned newer version is also healed to the stable launcher.
        yield* fs.writeFileString(unit.path, renderBootServiceUnit(unitPlan(root, "1.2.0")));
        yield* runOnce();
        assert.equal(yield* fs.readFileString(unit.path), stableExpected);
        assert.equal(unit.reloads, 2);

        // If `.unit-reload-pending` cannot be durably written, abort before rewriting the unit.
        const blockedLegacy = renderBootServiceUnit(unitPlan(root, "1.0.0"));
        yield* fs.writeFileString(unit.path, blockedLegacy);
        yield* fs.makeDirectory(unitReloadPendingPath(root, path), { recursive: true });
        yield* runOnce();
        assert.equal(yield* fs.readFileString(unit.path), blockedLegacy);
        assert.equal(unit.reloads, 2);
        yield* fs.remove(unitReloadPendingPath(root, path), { recursive: true });
        yield* runOnce();
        assert.equal(yield* fs.readFileString(unit.path), stableExpected);
        assert.equal(unit.reloads, 3);

        // Custom, foreign-home, and wrapped ExecStart units are warned on and never overwritten.
        const unmigratedUnits = [
          {
            label: "/custom/bin/t3",
            contents: renderBootServiceUnit({
              ...stableUnitPlan(root),
              program: ["/custom/bin/t3", "__service-launcher"],
            }),
          },
          {
            label: "/srv/special/runtime/versions/1.2.3/t3",
            contents: renderBootServiceUnit({
              ...stableUnitPlan(root),
              program: ["/srv/special/runtime/versions/1.2.3/t3", "__service-launcher"],
            }),
          },
          {
            label: "/usr/bin/env",
            contents: renderBootServiceUnit({
              ...stableUnitPlan(root),
              program: [
                "/usr/bin/env",
                path.join(root, "runtime", "versions", "1.0.0", "t3"),
                "__service-launcher",
              ],
            }),
          },
        ];
        for (const entry of unmigratedUnits) {
          yield* fs.writeFileString(unit.path, entry.contents);
          const warnings: string[] = [];
          const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            warnings.push(String(chunk));
            return true;
          });
          try {
            yield* runOnce();
          } finally {
            spy.mockRestore();
          }
          assert.equal(yield* fs.readFileString(unit.path), entry.contents);
          assert.isTrue(
            warnings.some(
              (line) => line.includes(entry.label) && line.includes("t3 service install"),
            ),
          );
        }
      }),
  );

  fakeRuntimeIt(
    "rejects a remote update if a concurrent prune removes the target runtime before selection",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-select-race-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const rejectedReasonPath = path.join(root, "rejected-reason");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "db-content");

        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          `
import { writeFileSync } from "node:fs";
process.on("message", (message) => {
  if (message.type === "update-rejected") {
    writeFileSync(${JSON.stringify(rejectedReasonPath)}, message.reason);
    process.exit(0);
  }
});
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
setInterval(() => {}, 1_000);
`,
        );
        const targetDir = path.join(root, "runtime", "versions", "1.1.0");
        yield* writeFakeRuntime(fs, path, targetDir, "process.exit(0);\n");

        const initialState = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, initialState));

        const launcher = new Launcher(root, initialState, {
          launcherVersion: undefined,
          backupSpaceProbe: {
            readFreeBytes: async () => {
              // Simulate a concurrent prune removing an aged staged target while backup capacity is checked.
              await NodeFSP.rm(targetDir, { recursive: true, force: true });
              return 1024 * 1024 * 1024;
            },
          },
        });
        yield* Effect.promise(() =>
          expect(launcher.run()).rejects.toThrow("Active child exited unexpectedly (0)."),
        );

        assert.equal(
          yield* fs.readFileString(rejectedReasonPath),
          "The requested target runtime is missing or incomplete.",
        );
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), initialState);
      }),
  );

  const runPosixStableAcceptance = (platform: "linux" | "darwin") =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-e2e-stable-" });
      const home = path.join(tempRoot, "home");
      const baseDir = path.join(home, ".t3");
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const databasePath = path.join(baseDir, "userdata", "state.sqlite");
      const delegateRanPath = path.join(tempRoot, "delegate-ran");
      const startedAfterPrunePath = path.join(tempRoot, "started-after-prune");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");

      const childSource = (version: string) => `
import { writeFileSync } from "node:fs";
if (process.argv[2] === "__service-launcher") {
  if (process.env.T3_SERVICE_LAUNCHER_PROBE === "1") {
    process.stdout.write("service-launcher-probe-ok\\n");
    process.exit(0);
  }
  const marker = process.env.T3_SERVICE_LAUNCHER_DELEGATE === "1"
    ? ${JSON.stringify(delegateRanPath)}
    : ${JSON.stringify(startedAfterPrunePath)};
  writeFileSync(marker, ${JSON.stringify(version)});
  process.exit(0);
}
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT ?? "{}");
if (context.update?.status === "pending") {
  process.on("message", (message) => {
    if (message.type === "committed") setInterval(() => {}, 1_000);
  });
  process.send({ type: "prepared", updateId: context.update.id });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        const versionDir = path.join(baseDir, "runtime", "versions", version);
        yield* writeFakeRuntime(fs, path, versionDir, childSource(version));
        yield* fs.utimes(path.join(versionDir, ".install-complete"), 0, 0);
      }

      // Install at version A (1.0.0) using the real BootService installer.
      const managerRunner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          Effect.succeed({
            stdout: input.args.includes("--version")
              ? "t3 v1.0.0\n"
              : input.command === "loginctl"
                ? "yes\n"
                : input.command === "systemctl" && input.args.includes("is-enabled")
                  ? "enabled\n"
                  : input.command === "systemctl" && input.args.includes("is-active")
                    ? "active\n"
                    : input.command === "lsof"
                      ? "p1\nftxt\nn/bin/sh\n"
                      : "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(input.command === "busctl" ? 1 : 0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
      });
      const bootService = yield* BootService.make({
        baseDir,
        logsDir: path.join(baseDir, "userdata", "logs"),
        cliVersion: "1.0.0",
        host: { execPath: "/usr/bin/t3" },
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, managerRunner),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, platform),
            Layer.succeed(HostProcess.UserId, 501),
            Layer.succeed(HostProcess.ExecutablePath, "/usr/bin/t3"),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("no release download expected")),
            ),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } })),
          ),
        ),
      );
      const plan = yield* bootService.install();
      const initialUnit = yield* fs.readFileString(plan.unitPath);
      const expectedProgram = serviceCurrentEntryPath(baseDir, platform, path);
      assert.equal(bootServiceProgramOf(initialUnit), expectedProgram);
      assert.notInclude(initialUnit, "runtime/versions/");
      assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(baseDir)), "1.0.0");
      assert.equal(runningLauncherVersion(baseDir, expectedProgram), "1.0.0");

      // In-app update A (1.0.0) -> B (1.1.0) with installed launcherVersion exercising probe + handoff.
      const unit = {
        path: plan.unitPath,
        reloads: 0,
        reload: async () => {
          unit.reloads += 1;
          return platform !== "darwin";
        },
      };
      const launcher = new Launcher(
        baseDir,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
          launcherVersion: "1.0.0",
        },
      );
      const outcome = yield* Effect.promise(() => launcher.run());
      assert.equal(outcome, "stopped");
      assert.equal(yield* fs.readFileString(delegateRanPath), "1.1.0");

      const unitAfterUpdate = yield* fs.readFileString(plan.unitPath);
      assert.equal(unitAfterUpdate, initialUnit);
      assert.notInclude(unitAfterUpdate, "runtime/versions/");
      assert.equal(unit.reloads, 0);
      assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(baseDir)), "1.1.0");
      assert.equal(runningLauncherVersion(baseDir, expectedProgram), "1.1.0");

      // Prune A (1.0.0) on this platform with the installed unit path and program reference.
      yield* TestClock.setTime(24 * 60 * 60 * 1_000);
      const program = bootServiceProgramOf(unitAfterUpdate);
      assert.equal(program, expectedProgram);
      const removed = yield* prunePinnedRuntimes({
        baseDir,
        keep: ["1.1.0"],
        unitPath: plan.unitPath,
        references: program === undefined ? [] : [program],
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(ProcessRunner.ProcessRunner, managerRunner),
      );
      assert.deepEqual(removed, ["1.0.0"]);
      assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime", "versions", "1.0.0")));

      // Starting the service directly through the unit's registered executable still runs B.
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            NodeChildProcess.execFile(program!, ["__service-launcher"], (error) =>
              error === null ? resolve() : reject(error),
            );
          }),
      );
      assert.equal(yield* fs.readFileString(startedAfterPrunePath), "1.1.0");
    });

  // Linux pruning inspects real `/proc`, so gate the systemd row to Linux hosts.
  it.effect.runIf(isLinuxHost)(
    "installs systemd at version A via BootService, updates in-app to B with launcher handoff, prunes A, and restarts cleanly from the unit program",
    () => runPosixStableAcceptance("linux"),
  );

  fakeRuntimeIt(
    "installs launchd at version A via BootService, updates in-app to B with launcher handoff, prunes A, and restarts cleanly from the unit program",
    () => runPosixStableAcceptance("darwin"),
  );

  it.effect.runIf(isWindowsHost)(
    "installs Windows Task Scheduler at version A, defers locked update to B until restart, prunes A, and executes the registered B launcher",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-win-e2e-stable-" });
        const home = path.join(tempRoot, "home");
        const baseDir = path.join(home, ".t3");
        const localAppData = path.join(home, "AppData", "Local");
        const statePath = path.join(baseDir, "runtime", "service-state.json");
        for (const version of ["1.0.0", "1.1.0"]) {
          const versionDir = path.join(baseDir, "runtime", "versions", version);
          yield* fs.makeDirectory(versionDir, { recursive: true });
          yield* fs.copyFile(process.execPath, path.join(versionDir, "t3.exe"));
          const sentinel = path.join(versionDir, ".install-complete");
          yield* fs.writeFileString(sentinel, `${version}\n`);
          yield* fs.utimes(sentinel, 0, 0);
        }
        const ino100 = NodeFS.statSync(
          path.join(baseDir, "runtime", "versions", "1.0.0", "t3.exe"),
        ).ino;
        const ino110 = NodeFS.statSync(
          path.join(baseDir, "runtime", "versions", "1.1.0", "t3.exe"),
        ).ino;
        assert.notEqual(ino100, ino110);

        let registeredXml = "";
        let holdingProcess: NodeChildProcess.ChildProcess | undefined;
        const stopHolder = async () => {
          const holder = holdingProcess;
          holdingProcess = undefined;
          if (holder === undefined || holder.exitCode !== null) return;
          const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
          holder.kill();
          await exited;
        };
        yield* Effect.addFinalizer(() => Effect.promise(stopHolder));

        const managerRunner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.gen(function* () {
              if (input.args[0] === "/Create") {
                const xmlFile = input.args[input.args.indexOf("/XML") + 1];
                if (xmlFile !== undefined) {
                  registeredXml = decodeServiceUnit(yield* fs.readFile(xmlFile));
                }
              }
              if (input.args[0] === "/End") {
                yield* Effect.promise(stopHolder);
              }
              return {
                stdout: input.args.includes("--version")
                  ? "t3 v1.0.0\n"
                  : input.args[0] === "/Query"
                    ? registeredXml
                    : input.command.toLowerCase().includes("powershell")
                      ? "C:\\Windows\\explorer.exe\n"
                      : "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(
                  input.args[0] === "/Query" && registeredXml === "" ? 1 : 0,
                ),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }).pipe(Effect.orDie),
        });

        const makeWinBootService = (cliVersion: string) =>
          BootService.make({
            baseDir,
            logsDir: path.join(baseDir, "userdata", "logs"),
            cliVersion,
            host: { execPath: process.execPath },
          }).pipe(
            Effect.provideService(ProcessRunner.ProcessRunner, managerRunner),
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(HostProcess.Platform, "win32"),
                Layer.succeed(HostProcess.ExecutablePath, process.execPath),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make(() => Effect.die("no release download expected")),
                ),
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: {
                      HOME: home,
                      USERPROFILE: home,
                      LOCALAPPDATA: localAppData,
                      USERDOMAIN: "PC",
                      USERNAME: "theo",
                      windir: "C:\\Windows",
                    },
                  }),
                ),
              ),
            ),
          );

        const bootService100 = yield* makeWinBootService("1.0.0");
        const plan = yield* bootService100.install();
        const expectedProgram = serviceCurrentEntryPath(baseDir, "win32", path);
        assert.equal(bootServiceProgramOf(registeredXml), expectedProgram);
        assert.notInclude(registeredXml, "versions");
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(baseDir)), "1.0.0");
        assert.equal(NodeFS.statSync(expectedProgram).ino, ino100);

        // Hold a real Windows OS image lock on runtime/current/t3.exe while committing 1.1.0.
        holdingProcess = NodeChildProcess.spawn(
          expectedProgram,
          ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              holdingProcess!.once("error", reject);
              holdingProcess!.stdout!.once("data", () => resolve());
            }),
        );

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "win-e2e",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        const reconcileLogs: Array<string> = [];
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            unit: { path: plan.unitPath, reload: async () => true },
            lockStateFirst: true,
            allowLocked: true,
            targetPlatform: "win32",
            runtimeExists: async (_dir, v) =>
              NodeFS.existsSync(path.join(baseDir, "runtime", "versions", v, "t3.exe")),
            log: (line) => {
              reconcileLogs.push(line);
            },
          }),
        );

        // Under real Windows image lock, current stays on 1.0.0 and persists .current-update-pending.
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(baseDir)), "1.0.0");
        assert.equal(NodeFS.statSync(expectedProgram).ino, ino100);
        assert.deepEqual(yield* Effect.promise(() => readCurrentUpdatePending(baseDir)), {
          pending: true,
          version: "1.1.0",
        });
        assert.isTrue(reconcileLogs.some((line) => line.includes("deferred update")));

        const bootService110 = yield* makeWinBootService("1.1.0");
        const pendingStatus = yield* bootService110.status;
        assert.isFalse(pendingStatus.current);
        assert.include(pendingStatus.problems ?? [], "restart-pending");

        // Restart ends the locked launcher, atomically replaces runtime/current/t3.exe with 1.1.0, and clears pending state.
        assert.equal(yield* bootService110.restart, "restarted");
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(baseDir)), "1.1.0");
        assert.equal(NodeFS.statSync(expectedProgram).ino, ino110);
        assert.deepEqual(yield* Effect.promise(() => readCurrentUpdatePending(baseDir)), {
          pending: false,
        });
        assert.equal(runningLauncherVersion(baseDir, expectedProgram), "1.1.0");

        // Prune 1.0.0 and verify the registered Task Scheduler program still matches 1.1.0 and executes.
        yield* TestClock.setTime(24 * 60 * 60 * 1_000);
        const program = bootServiceProgramOf(registeredXml);
        assert.equal(program, expectedProgram);
        const removed = yield* prunePinnedRuntimes({
          baseDir,
          keep: ["1.1.0"],
          unitPath: plan.unitPath,
          references: program === undefined ? [] : [program],
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(ProcessRunner.ProcessRunner, managerRunner),
        );
        assert.deepEqual(removed, ["1.0.0"]);
        assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime", "versions", "1.0.0")));
        assert.equal(NodeFS.statSync(program!).ino, ino110);

        const stdout = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              NodeChildProcess.execFile(
                program!,
                ["-e", "process.stdout.write('windows-stable-ok')"],
                (error, out) => (error === null ? resolve(out) : reject(error)),
              );
            }),
        );
        assert.equal(stdout, "windows-stable-ok");
      }),
  );

  fakeRuntimeIt(
    "waits without exiting and restarts once the other owner releases the T3 home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          [
            `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
            `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
            `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
            'process.send("owner");',
            "setInterval(() => {}, 1_000);",
          ].join("\n"),
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const owned = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("owns this T3 home")) refused.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const listener = (child: NodeChildProcess.ChildProcess) =>
          void child.once("message", () => owned.resolve());
        spawnListeners.add(listener);
        yield* Effect.addFinalizer(() => Effect.sync(() => spawnListeners.delete(listener)));
        const spawnsBefore = spawnedChildren.length;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { stateDirOwnerPollMs: 10 },
        );
        let completed = false;
        const running = launcher.run().finally(() => {
          completed = true;
        });
        yield* Effect.promise(() => refused.promise);
        assert.isFalse(completed);
        // An idle launcher must not make an SSH launch wait for a server it is not starting.
        assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
        otherOwner.close();
        yield* Effect.promise(() => owned.promise);
        assert.isTrue(yield* Effect.promise(() => serviceLauncherIsServing(root)));
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
        assert.strictEqual(spawnedChildren.length - spawnsBefore, 2);
      }),
  );

  fakeRuntimeIt(
    "keeps a pending update while owned and rolls a failed resumed trial back to the other owner's writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-update-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const startsPath = path.join(root, "starts.log");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before update");
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            [
              `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
              `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
              `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
              "const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);",
              `require("node:fs").appendFileSync(${JSON.stringify(startsPath)}, context.childVersion + "\\n");`,
              'if (context.update?.status === "pending") {',
              `  require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "migrated by failed trial");`,
              "  process.exit(1);",
              "}",
              'process.send("active");',
              "setInterval(() => {}, 1_000);",
            ].join("\n"),
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const active = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("owns this T3 home")) refused.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const listener = (child: NodeChildProcess.ChildProcess) =>
          void child.on("message", (message) => message === "active" && active.resolve());
        spawnListeners.add(listener);
        yield* Effect.addFinalizer(() => Effect.sync(() => spawnListeners.delete(listener)));
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { stateDirOwnerPollMs: 10 },
        );
        const running = launcher.run();
        yield* Effect.promise(() => refused.promise);
        const idle = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(idle.activeVersion, "1.0.0");
        assert.strictEqual(idle.update?.status, "pending");
        assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", "update-1")));

        yield* fs.writeFileString(databasePath, "written by the other owner");
        otherOwner.close();
        yield* Effect.promise(() => active.promise);
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(state.activeVersion, "1.0.0");
        assert.strictEqual(state.update?.status, "rolled-back");
        assert.strictEqual(yield* fs.readFileString(startsPath), "1.1.0\n1.0.0\n");
        assert.strictEqual(yield* fs.readFileString(databasePath), "written by the other owner");
      }),
  );

  fakeRuntimeIt("confirms a committed update before dropping its backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-slow-discard-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const backupPath = path.join(root, "runtime", "db-backup", "update-1");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      // The trial gives the launcher 30 seconds to answer "prepared". A backup drop that
      // takes longer used to sit in front of that reply, so the trial exited and the
      // launcher started the new version a second time.
      const childSource = `
import { existsSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
let answered = false;
process.on("message", (message) => {
  if (message.type !== "committed" || answered) return;
  answered = true;
  process.send({ type: "confirms", backupPresent: existsSync(${JSON.stringify(backupPath)}) });
});
setTimeout(() => {
  if (!answered) process.send({ type: "confirms", backupPresent: null });
}, 5_000);
process.send({ type: "prepared", updateId: context.update.id });
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* fs.makeDirectory(path.join(backupPath, "database"), { recursive: true });
      yield* fs.writeFileString(path.join(backupPath, "database", "state.sqlite"), "before trial");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const discardStarted = Promise.withResolvers<void>();
      const releaseDiscard = Promise.withResolvers<void>();
      const confirmed = Promise.withResolvers<boolean | null>();
      const listener = (child: NodeChildProcess.ChildProcess) =>
        child.on("message", (message) => {
          const confirms = message as { type?: unknown; backupPresent?: boolean | null };
          if (confirms.type === "confirms") confirmed.resolve(confirms.backupPresent ?? null);
        });
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowRm.path = backupPath;
          slowRm.started = () => discardStarted.resolve();
          slowRm.wait = releaseDiscard.promise;
          spawnListeners.add(listener);
        }),
        () =>
          Effect.sync(() => {
            releaseDiscard.resolve();
            slowRm.path = undefined;
            slowRm.started = undefined;
            slowRm.wait = undefined;
            spawnListeners.delete(listener);
          }),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          releaseDiscard.resolve();
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      yield* Effect.promise(() => discardStarted.promise);
      assert.isTrue(yield* Effect.promise(() => confirmed.promise));
      releaseDiscard.resolve();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  fakeRuntimeIt("fails a pending update when its backup cannot be dropped while owned", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-stale-backup-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before update");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        `process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED});\n`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const refused = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this T3 home")) refused.resolve();
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          failRm.path = path.join(root, "runtime", "db-backup", "update-1");
        }),
        () =>
          Effect.sync(() => {
            failRm.path = undefined;
          }),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.promise(() => refused.promise);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.strictEqual(state.activeVersion, "1.0.0");
      assert.strictEqual(state.update?.status, "failed");
    }),
  );

  fakeRuntimeIt("records how the server ended, for the next start to attribute", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launcher-exit-" });
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        ['process.send("up");', "setInterval(() => {}, 1_000);"].join("\n"),
      );
      const statePath = path.join(root, "runtime", "state.json");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const killed = Promise.withResolvers<number | undefined>();
      const listener = (child: NodeChildProcess.ChildProcess) =>
        void child.once("message", () => {
          // The launcher listened first, so the record is written by now.
          child.once("exit", () => killed.resolve(child.pid));
          child.kill("SIGKILL");
        });
      spawnListeners.add(listener);
      yield* Effect.addFinalizer(() => Effect.sync(() => spawnListeners.delete(listener)));
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run().catch(() => undefined);
      const pid = yield* Effect.promise(() => killed.promise);
      spawnListeners.delete(listener);
      const record = yield* fs.readFileString(path.join(root, SERVER_EXIT_FILE));
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.deepEqual(JSON.parse(record), {
        pid,
        code: null,
        signal: "SIGKILL",
        stopRequested: false,
      });
    }),
  );

  it.effect("treats the T3 home as owned while the lock or a pre-lock server holds it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-owned-" });
      const stateDir = path.join(root, "userdata");
      const recordPath = path.join(stateDir, "server-runtime.json");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));

      using owner = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
      owner.exec("BEGIN EXCLUSIVE;");
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      owner.close();

      const record = { version: 1, pid: process.pid, port: 1, origin: "", startedAt: "" };
      yield* fs.writeFileString(recordPath, JSON.stringify(record));
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, ownerId: "lock-aware" }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      // This process started after 1970, so its PID was reused since that record.
      yield* fs.writeFileString(
        recordPath,
        JSON.stringify({ ...record, startedAt: "1970-01-01T00:00:00Z" }),
      );
      const startTime =
        HostProcess.Platform.defaultValue() === "win32"
          ? "2000-01-01T00:00:00.000Z"
          : "Sat Jan  1 00:00:00 2000";
      using _ownerStartTime = vi
        .spyOn(NodeChildProcess, "execFile")
        .mockImplementationOnce((...args) => {
          const callback = args[3];
          if (typeof callback === "function") callback(null, startTime, "");
          return new NodeChildProcess.ChildProcess();
        });
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
    }),
  );

  const commitUpdate = (
    render = renderBootServiceUnit,
    missingUnit = false,
    legacyInstall = false,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service 100% & <test>-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const activatedPath = path.join(root, "activated");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const unit = yield* fakeServiceUnit(fs, path, root, "1.0.0", render);
      if (missingUnit) yield* fs.remove(unit.path);
      const currentLink = path.join(root, "runtime", "current");
      const childSource = `
import assert from "node:assert/strict";
import { existsSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
assert.equal(context.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
if (context.update?.status === "pending") {
  const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
  assert.equal(state.activeVersion, "1.0.0");
  assert.equal(state.update.status, "pending");
  ${
    missingUnit
      ? `assert.equal(existsSync(${JSON.stringify(unit.path)}), false);`
      : `assert.equal(readlinkSync(${JSON.stringify(currentLink)}), "versions/1.0.0");`
  }
  process.on("message", (message) => {
    if (message.type === "committed") {
      const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
      assert.equal(state.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update.status, "committed");
      writeFileSync(${JSON.stringify(activatedPath)}, message.updateId);
      process.exit(0);
    }
  });
  process.send({ type: "prepared", updateId: context.update.id });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      // The old CLI installs the new runtime but writes state with its own protocol.
      yield* fs.writeFileString(
        statePath,
        `${JSON.stringify(
          {
            protocol: legacyInstall ? 3 : SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          },
          null,
          2,
        )}\n`,
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { serviceUnit: unit },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => "launcher unexpectedly completed",
          (cause: unknown) => String(cause),
        ),
      );
      assert.include(failure, "Active child exited unexpectedly (0)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
      assert.equal(yield* fs.readFileString(activatedPath), state.update?.id);
      const recover = () =>
        Effect.gen(function* () {
          const fresh = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
            { serviceUnit: unit },
          );
          const running = fresh.run();
          yield* Effect.promise(() => fresh.stop("SIGTERM"));
          yield* Effect.promise(() => running);
        });
      return { fs, root, unit, recover };
    });

  fakeRuntimeEach([
    {
      name: "systemd after a protocol-3 local upgrade",
      render: renderBootServiceUnit,
      legacyInstall: true,
    },
    {
      name: "launchd",
      legacyInstall: false,
      render: (plan: Parameters<typeof renderBootServicePlist>[0]) =>
        renderBootServicePlist(plan, {
          homeDir: "/Users/test & <user>",
          environmentPath: "/usr/bin:/custom/runtime/versions/1.0.0",
        }),
    },
    {
      name: "Task Scheduler",
      legacyInstall: false,
      render: (plan: Parameters<typeof renderBootServiceTask>[0]) =>
        renderBootServiceTask(
          { ...plan, program: [`${plan.program[0]}.exe`, "__service-launcher"] },
          {
            userId: "PC\\theo",
            homeDir: "C:\\Users\\theo",
            conhostPath: "C:\\Windows\\System32\\conhost.exe",
          },
        ),
    },
  ])(
    "commits and repoints $name only after the trial reports prepared",
    ({ render, legacyInstall }) =>
      Effect.gen(function* () {
        const { fs, root, unit } = yield* commitUpdate(render, false, legacyInstall);
        const expected = render(stableUnitPlan(root));
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 1);
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.1.0");
      }),
  );

  fakeRuntimeIt(
    "keeps a durable commit through unit failure and retries a failed reload on restart",
    () =>
      Effect.gen(function* () {
        const { fs, root, unit, recover } = yield* commitUpdate(renderBootServiceUnit, true);
        assert.equal(unit.reloads, 0);
        const original = renderBootServiceUnit(unitPlan(root, "1.0.0"));
        const expected = renderBootServiceUnit(stableUnitPlan(root));
        assert.equal(unit.loadedContents, original);
        yield* fs.writeFileString(unit.path, original);
        unit.failReload = true;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.1.0");
        assert.equal(unit.reloads, 1);
        assert.equal(unit.loadedContents, original);

        unit.failReload = false;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 2);

        // Once the reload succeeded, another restart needs no reload.
        yield* recover();
        assert.equal(unit.reloads, 2);
      }),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "needs a t3.exe stand-in",
    () => {
      it.effect.each([
        { reportsPrepared: true, outcome: ["1.1.0", "committed", undefined] },
        { reportsPrepared: false, outcome: ["1.0.0", "rolled-back", "prepared-timeout"] },
      ] as const)(
        "keeps a trial that reports migration progress until it stops (prepared $reportsPrepared)",
        ({ reportsPrepared, outcome }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-service-launcher-progress-",
            });
            const statePath = path.join(root, "runtime", "service-state.json");
            const databasePath = path.join(root, "userdata", "state.sqlite");
            yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
            yield* fs.writeFileString(databasePath, "before trial");
            const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  process.on("message", (message) => {
    if (message === "migrate") {
      process.send({ type: "preparing", updateId: context.update.id });
      process.send("migrated");
    } else if (message === "finish") {
      process.send({ type: "prepared", updateId: context.update.id });
    } else if (message.type === "committed") {
      process.exit(0);
    }
  });
  process.send("trial-started");
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-accepted") process.send("update-accepted");
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
            for (const version of ["1.0.0", "1.1.0"]) {
              yield* writeFakeRuntime(
                fs,
                path,
                path.join(root, "runtime", "versions", version),
                childSource,
              );
            }
            yield* Effect.promise(() =>
              writeServiceState(statePath, {
                protocol: SERVICE_LAUNCHER_PROTOCOL,
                activeVersion: "1.0.0",
              }),
            );
            const listeners: Array<(child: NodeChildProcess.ChildProcess) => void> = [];
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => listeners.forEach((listener) => spawnListeners.delete(listener))),
            );
            const fromChild = (text: string) =>
              new Promise<NodeChildProcess.ChildProcess>((resolve) => {
                const listener = (child: NodeChildProcess.ChildProcess) =>
                  child.on("message", (message) => {
                    if (message === text) resolve(child);
                  });
                listeners.push(listener);
                spawnListeners.add(listener);
              });
            const accepted = fromChild("update-accepted");
            const trialStarted = fromChild("trial-started");

            const launcher = new Launcher(
              root,
              yield* Effect.promise(() => readServiceState(statePath)),
            );
            const running = launcher.run().then(
              () => Promise.reject(new Error("launcher unexpectedly completed")),
              () => undefined,
            );
            yield* Effect.promise(() => accepted);
            // The hand-off timer is already on the real clock; the trial's deadline is not.
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
            const trial = yield* Effect.promise(() => trialStarted);
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(29 * 60_000));
            // The first deadline fires after the launcher queued the progress report, before it handles it.
            trial.on("message", (message) => {
              if (Predicate.hasProperty(message, "type") && message.type === "preparing") {
                vi.advanceTimersByTime(60_000);
              }
            });
            const migrated = new Promise<void>((resolve) =>
              trial.on("message", (message) => {
                if (message === "migrated") resolve();
              }),
            );
            trial.send("migrate");
            yield* Effect.promise(() => migrated);
            // Past the trial's first deadline, and before or after the one its progress set.
            yield* Effect.promise(() =>
              vi.advanceTimersByTimeAsync((reportsPrepared ? 29 : 31) * 60_000),
            );
            if (reportsPrepared && trial.connected) trial.send("finish");
            yield* Effect.promise(() => running);

            const state = yield* Effect.promise(() => readServiceState(statePath));
            assert.deepEqual(
              [
                state.activeVersion,
                state.update?.status,
                state.update?.status === "rolled-back" ? state.update.reason : undefined,
              ],
              [...outcome],
            );
          }),
      );
    },
  );

  fakeRuntimeIt("rolls back invalid trials with the startup environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-rollback-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const observationsPath = path.join(root, "environment-observations.jsonl");
      const envPath = path.join(root, SERVICE_ENV_FILE);
      yield* fs.writeFileString(envPath, "T3CODE_TEST_SERVICE_TOKEN=initial\n");
      vi.stubEnv("T3CODE_HOME", root);
      vi.stubEnv("T3CODE_TEST_SERVICE_TOKEN", "inherited");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
import { appendFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
appendFileSync(${JSON.stringify(observationsPath)}, JSON.stringify({
  token: process.env.T3CODE_TEST_SERVICE_TOKEN,
  update: context.update?.status ?? "active",
}) + "\\n");
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  writeFileSync(${JSON.stringify(envPath)}, "T3CODE_TEST_SERVICE_TOKEN=changed\\n");
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, root, "0.9.0");

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
          environment: yield* Effect.promise(() => readServiceEnvironment(root)),
        },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(stableUnitPlan(root)),
      );
      assert.equal(yield* Effect.promise(() => readServiceCurrentVersion(root)), "1.0.0");
      assert.equal(unit.reloads, 1);
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
      const observations = (yield* fs.readFileString(observationsPath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(observations, [
        { token: "initial", update: "active" },
        { token: "initial", update: "pending" },
        { token: "initial", update: "rolled-back" },
      ]);
      assert.equal((yield* HostProcess.Environment).T3CODE_TEST_SERVICE_TOKEN, "inherited");
      assert.equal(yield* fs.readFileString(envPath), "T3CODE_TEST_SERVICE_TOKEN=changed\n");
    }),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "needs a t3.exe stand-in",
    () => {
      it.effect.each([false, true, undefined] as const)(
        "snapshots the database unless the target migrates nothing (migratesDatabase %s)",
        (migratesDatabase) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-service-launcher-nomig-",
            });
            const statePath = path.join(root, "runtime", "service-state.json");
            const databasePath = path.join(root, "userdata", "state.sqlite");
            const seenPath = path.join(root, "backup-seen.txt");
            yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
            yield* fs.writeFileString(databasePath, "database");
            const encoded = JSON.stringify({ databasePath, seenPath, migratesDatabase });
            const childSource = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  const backupDir = join(paths.databasePath, "..", "..", "runtime", "db-backup", context.update.id);
  writeFileSync(paths.seenPath, String(existsSync(backupDir)));
  process.exit(1);
} else if (context.update === undefined) {
  process.send({
    type: "request-update",
    targetVersion: "1.1.0",
    dbPath: paths.databasePath,
    ...(paths.migratesDatabase === undefined ? {} : { migratesDatabase: paths.migratesDatabase }),
  });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
            for (const version of ["1.0.0", "1.1.0"]) {
              yield* writeFakeRuntime(
                fs,
                path,
                path.join(root, "runtime", "versions", version),
                childSource,
              );
            }
            yield* Effect.promise(() =>
              writeServiceState(statePath, {
                protocol: SERVICE_LAUNCHER_PROTOCOL,
                activeVersion: "1.0.0",
              }),
            );
            let spaceChecks = 0;
            const launcher = new Launcher(
              root,
              yield* Effect.promise(() => readServiceState(statePath)),
              {
                backupSpaceProbe: {
                  readFreeBytes: async () => {
                    spaceChecks += 1;
                    return Number.MAX_SAFE_INTEGER;
                  },
                },
              },
            );
            yield* Effect.promise(() =>
              launcher.run().then(
                () => Promise.reject(new Error("launcher unexpectedly completed")),
                () => Promise.resolve(),
              ),
            );

            const snapshots = migratesDatabase !== false;
            assert.equal(yield* fs.readFileString(seenPath), String(snapshots));
            assert.equal(spaceChecks, snapshots ? 1 : 0);
            const state = yield* Effect.promise(() => readServiceState(statePath));
            assert.equal(state.activeVersion, "1.0.0");
            assert.equal(state.update?.status, "rolled-back");
            assert.equal(yield* fs.readFileString(databasePath), "database");
          }),
      );
    },
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "needs a t3.exe stand-in",
    () => {
      it.effect.each(["file", "symlink", "dangling symlink"] as const)(
        "restores the database when a migrating trial exits, with the database a %s",
        (kind) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-db-" });
            const statePath = path.join(root, "runtime", "service-state.json");
            const databasePath = path.join(root, "userdata", "state.sqlite");
            const databaseFile =
              kind === "file" ? databasePath : path.join(root, "data", "original.sqlite");
            const linkTarget = kind === "dangling symlink" ? "../original.sqlite" : databaseFile;
            const original = "database before migration";
            yield* fs.makeDirectory(path.dirname(databaseFile), { recursive: true });
            if (kind === "dangling symlink") {
              yield* fs.makeDirectory(path.join(root, "data", "sub"));
              yield* fs.symlink(path.join(root, "data", "sub"), path.dirname(databasePath));
            } else {
              yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
            }
            yield* fs.writeFileString(databaseFile, original);
            if (kind !== "file") yield* fs.symlink(linkTarget, databasePath);
            const encodedDatabasePath = JSON.stringify(databasePath);
            const childSource = `
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "database after migration");
  writeFileSync(context.update.dbPath + "-wal", "trial wal");
  writeFileSync(context.update.dbPath + "-shm", "trial shm");
  ${kind === "dangling symlink" ? "unlinkSync(realpathSync(context.update.dbPath));" : ""}
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
            for (const version of ["1.0.0", "1.1.0"]) {
              yield* writeFakeRuntime(
                fs,
                path,
                path.join(root, "runtime", "versions", version),
                childSource,
              );
            }
            yield* Effect.promise(() =>
              writeServiceState(statePath, {
                protocol: SERVICE_LAUNCHER_PROTOCOL,
                activeVersion: "1.0.0",
              }),
            );

            const launcher = new Launcher(
              root,
              yield* Effect.promise(() => readServiceState(statePath)),
            );
            yield* Effect.promise(() =>
              launcher.run().then(
                () => Promise.reject(new Error("launcher unexpectedly completed")),
                () => Promise.resolve(),
              ),
            );

            const state = yield* Effect.promise(() => readServiceState(statePath));
            assert.equal(state.activeVersion, "1.0.0");
            assert.equal(state.update?.status, "rolled-back");
            assert.equal(yield* fs.readFileString(databaseFile), original);
            if (kind !== "file") assert.equal(yield* fs.readLink(databasePath), linkTarget);
            assert.isFalse(yield* fs.exists(path.join(root, "original.sqlite")));
            assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
            assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
            const updateId = state.update?.id;
            assert.isDefined(updateId);
            assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", updateId)));
          }),
      );
    },
  );

  fakeRuntimeIt("rolls a migrating trial back without copying a WAL database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-walpin-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const listingPath = path.join(root, "backup-listing.txt");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      const seed = new NodeSqlite.DatabaseSync(databasePath);
      seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1), (2);");
      seed.close();
      const encoded = JSON.stringify({ databasePath, listingPath });
      const childSource = `
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  const backupDir = join(paths.databasePath, "..", "..", "runtime", "db-backup", context.update.id);
  writeFileSync(paths.listingPath, readdirSync(backupDir).join(","));
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 1; PRAGMA busy_timeout = 0");
  db.exec("CREATE TABLE u (y); INSERT INTO t VALUES (3)");
  for (let i = 0; i < 500; i++) db.exec("INSERT INTO u VALUES (" + i + ")");
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
  db.close();
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      assert.equal(yield* fs.readFileString(listingPath), "wal-pin.json");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "rolled-back");
      assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
      assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
      const restored = new NodeSqlite.DatabaseSync(databasePath);
      try {
        assert.deepEqual(
          restored
            .prepare("SELECT x FROM t ORDER BY x")
            .all()
            .map((row) => row.x),
          [1, 2],
        );
        assert.deepEqual(
          restored
            .prepare("SELECT name FROM sqlite_master")
            .all()
            .map((row) => row.name),
          ["t"],
        );
      } finally {
        restored.close();
      }
    }),
  );

  fakeRuntimeEach([
    { refusal: "busy", detail: "unpinnable:busy" },
    { refusal: "failed", detail: "file is not a database" },
  ] as const)(
    "fails the update with db-pin-$refusal instead of copying a WAL database it cannot pin",
    ({ refusal, detail }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-walpin-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const trialMarker = path.join(root, "trial-started");
        const backupListingPath = path.join(root, "backup-listing.json");
        const logPath = path.join(root, "launcher.log");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        if (refusal === "busy") {
          // A reader left on an older snapshot keeps every checkpoint from emptying the WAL.
          const writer = new NodeSqlite.DatabaseSync(databasePath);
          writer.exec(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x); INSERT INTO t VALUES (1);",
          );
          const reader = new NodeSqlite.DatabaseSync(databasePath);
          reader.exec("BEGIN");
          reader.prepare("SELECT count(*) FROM t").get();
          yield* Effect.addFinalizer(() => Effect.sync(() => reader.close()));
          writer.exec("INSERT INTO t VALUES (2)");
          writer.close();
        } else {
          // The header marks WAL mode, but its invalid page size makes the helper's SQLite throw.
          const header = Buffer.alloc(4096);
          header.write("SQLite format 3\0", 0, "latin1");
          header.set([0, 3, 2, 2], 16);
          yield* fs.writeFile(databasePath, header);
        }
        const logFd = NodeFS.openSync(logPath, "a");
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.closeSync(logFd)));
        const encoded = JSON.stringify({ root, databasePath, trialMarker, backupListingPath });
        const childSource = `
import { readdirSync, writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  writeFileSync(paths.backupListingPath, JSON.stringify(
    readdirSync(paths.root + "/runtime/db-backup/" + context.update.id),
  ));
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { walPinWaitMs: 200, output: logFd },
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepInclude(state.update, { status: "failed", reason: `db-pin-${refusal}` });
        assert.equal(state.activeVersion, "1.0.0");
        assert.isFalse(yield* fs.exists(trialMarker));
        assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
        const log = yield* fs.readFileString(logPath);
        assert.include(log, `(db-pin-${refusal})`);
        assert.include(log, detail);
      }),
  );

  fakeRuntimeEach(["wal", "delete"] as const)(
    "snapshots a %s-mode database once the server stops and restores its final state",
    (journalMode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-snapshot-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const observationsPath = path.join(root, "observations.json");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        // SQLite keeps -wal beside the symlink's target, so the backup must restore it there.
        yield* fs.symlink("actual.sqlite", databasePath);
        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec(`
        PRAGMA journal_mode = ${journalMode};
        CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
        INSERT INTO events (payload) SELECT 'before the update ' || i FROM n;
      `);
        seed.close();

        const encoded = JSON.stringify({ root, databasePath, observationsPath, journalMode });
        const childSource = `
import { readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.observationsPath + ".trial", JSON.stringify(
    readdirSync(paths.root + "/runtime/db-backup/" + context.update.id).sort(),
  ));
  const trial = new DatabaseSync(context.update.dbPath);
  trial.exec("PRAGMA journal_mode = " + paths.journalMode + "; INSERT INTO events (payload) VALUES ('trial');");
  trial.close();
  process.exit(1);
} else if (context.update === undefined) {
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = " + paths.journalMode + ";");
  const insert = db.prepare("INSERT INTO events (payload) VALUES (?)");
  const writer = setInterval(() => insert.run("written while serving"), 1);
  process.once("SIGTERM", () => {
    clearInterval(writer);
    insert.run("last write before stopping");
    const backupRoot = paths.root + "/runtime/db-backup";
    writeFileSync(paths.observationsPath, JSON.stringify({
      backupsAtStop: readdirSync(backupRoot).map((entry) => readdirSync(backupRoot + "/" + entry)),
      rows: db.prepare("SELECT count(*) AS n FROM events").get().n,
    }));
    db.close();
    process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.update?.status, "rolled-back");
        const observed = JSON.parse(yield* fs.readFileString(observationsPath));
        assert.deepEqual(observed.backupsAtStop, []);
        assert.isAbove(observed.rows, 501);
        // A WAL database is pinned rather than copied.
        assert.deepEqual(
          JSON.parse(yield* fs.readFileString(`${observationsPath}.trial`)),
          journalMode === "wal" ? ["wal-pin.json"] : ["database"],
        );
        const restored = new NodeSqlite.DatabaseSync(databasePath);
        try {
          assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
          assert.equal(
            restored.prepare("SELECT count(*) AS n FROM events").get()?.n,
            observed.rows,
          );
          assert.equal(
            restored
              .prepare(
                "SELECT count(*) AS n FROM events WHERE payload = 'last write before stopping'",
              )
              .get()?.n,
            1,
          );
        } finally {
          restored.close();
        }
      }),
  );

  const requestRejectedUpdate = (backupSpaceProbe: Partial<BackupSpaceProbe>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const replyPath = path.join(root, "rejection.txt");
      const trialMarker = path.join(root, "trial-started");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath, replyPath, trialMarker });
      const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { backupSpaceProbe },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      return {
        reason: yield* fs.readFileString(replyPath),
        trialStarted: yield* fs.exists(trialMarker),
        state: yield* Effect.promise(() => readServiceState(statePath)),
      };
    });

  fakeRuntimeIt("refuses a backup that cannot fit and leaves the server running", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.resolve(0),
        avoidsFullCopy: () => Promise.resolve(true),
      });

      assert.include(reason, "Not enough free disk space");
      assert.include(reason, "The server was not stopped");
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  fakeRuntimeIt("refuses the update when free space cannot be checked", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.reject(new Error("statfs unavailable")),
      });

      assert.include(
        reason,
        "Could not check that the database backup fits before updating: statfs unavailable",
      );
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  fakeRuntimeIt("holds its lock while it serves and stops the server over IPC, marker set", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-control-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const reportPath = path.join(root, "stopped-with-marker");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({
        databasePath,
        reportPath,
        markerPath: path.join(root, "runtime", SERVICE_STOP_MARKER_FILE),
      });
      const childSource = `
const fs = require("node:fs");
const paths = ${encoded};
process.on("message", (message) => {
  if (message.type !== "stop") return;
  fs.writeFileSync(paths.reportPath, String(fs.existsSync(paths.markerPath)));
  process.exit(0);
});
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const lockPath = serviceLauncherLockPath(root);
      const serving = Promise.withResolvers<void>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          lockPath,
          stopChildOverIpc: true,
          // The update request proves the child is up; refusing it leaves the server running.
          backupSpaceProbe: {
            readFreeBytes: () => {
              serving.resolve();
              return Promise.resolve(0);
            },
            avoidsFullCopy: () => Promise.resolve(false),
          },
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => Promise.race([serving.promise, running]));

      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      // What losing the task's console does.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(reportPath), "true");
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
    }),
  );

  it.effect("leaves a pending update alone when stopped while it starts up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-startup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      // Recovery would roll this back: the target runtime is missing.
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: path.join(root, "userdata", "state.sqlite"),
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lockPath = serviceLauncherLockPath(root);
      const launcher = new Launcher(root, pending, { lockPath });

      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // The lock is released only once the launcher is done with the home.
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
    }),
  );

  fakeRuntimeIt("starts no trial when stopped during the pre-update backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const childSource = "setInterval(() => {}, 1000);\n";
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const dbPath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      yield* fs.writeFileString(dbPath, "database");
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const childCount = spawnedChildren.length;
      const launcher = new Launcher(root, pending);

      // Recovery is already queued, so this stop lands while the backup runs.
      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // A trial started here arms its 30-minute prepared timer, which keeps the stopped launcher alive.
      assert.deepEqual(
        spawnedChildren.slice(childCount).map((child) => child.spawnargs.join(" ")),
        [],
      );
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
      const backupDir = path.join(root, "runtime", "db-backup", "update-1");
      assert.isFalse(yield* fs.exists(backupDir));
      assert.isFalse(yield* fs.exists(`${backupDir}.staging`));
    }),
  );

  fakeRuntimeIt("records no update when the server exits during the backup check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-exit-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath });
      const childSource = `
const paths = ${encoded};
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath }, () =>
  process.exit(3),
);
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: {
            readFreeBytes: () => {
              const child = spawnedChildren.at(-1)!;
              return new Promise((resolve) => {
                if (!child.connected) resolve(Number.MAX_SAFE_INTEGER);
                else child.once("disconnect", () => resolve(Number.MAX_SAFE_INTEGER));
              });
            },
          },
        },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => new Error("launcher unexpectedly completed"),
          (cause: unknown) => cause as Error,
        ),
      );

      assert.include(failure.message, "Active child exited unexpectedly (3)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("reclaims partial backups left by killed updates before checking space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-orphan-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const backupRoot = path.join(root, "runtime", "db-backup");
      const orphan = path.join(backupRoot, "earlier-update.staging");
      const completed = path.join(backupRoot, "completed-update");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "database"), "partial copy");
      yield* fs.makeDirectory(completed);
      yield* fs.writeFileString(path.join(completed, "database"), "complete copy");

      // The orphan is what keeps this disk too full for a full copy.
      const blocker = yield* Effect.promise(() =>
        databaseBackupBlocker(root, databasePath, {
          readFreeBytes: () => Promise.resolve((NodeFS.existsSync(orphan) ? 8 : 11) * 1024 ** 3),
          avoidsFullCopy: () => Promise.resolve(false),
        }),
      );

      assert.isUndefined(blocker);
      assert.isFalse(yield* fs.exists(orphan));
      assert.isTrue(yield* fs.exists(path.join(completed, "database")));
    }),
  );

  it.effect("checks database backup space against clone or full-copy needs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-blocker-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const check = (free: number, cloneable: boolean) =>
        Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(free),
            avoidsFullCopy: () => Promise.resolve(cloneable),
          }),
        );

      assert.isUndefined(yield* check(11 * 1024 ** 3, false));
      assert.isUndefined(yield* check(1.5 * 1024 ** 3, true));
      assert.include((yield* check(0.5 * 1024 ** 3, true)) ?? "", "1.0 GB needed, 0.5 GB free");
      const blocker = yield* check(8 * 1024 ** 3, false);
      assert.include(blocker ?? "", "Not enough free disk space");
      assert.include(blocker ?? "", "10.5 GB needed, 8.0 GB free");
      assert.include(blocker ?? "", "The server was not stopped");
    }),
  );
});
