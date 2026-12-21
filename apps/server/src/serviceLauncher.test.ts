import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
// @effect-diagnostics-next-line nodeBuiltinImport:off - observes the children the launcher spawns with Node built-ins.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - models the service manager reading disk through the launcher's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
// @effect-diagnostics-next-line nodeBuiltinImport:off - feeds deterministic chunked readable streams to full-copy cancellation tests.
import * as NodeStream from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Scope from "effect/Scope";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isProcessAlive } from "@t3tools/shared/processProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { vi } from "vite-plus/test";

import {
  renderBootServicePlist,
  renderBootServiceTask,
  renderBootServiceUnit,
} from "./cloud/bootService.ts";
import {
  checkDatabaseBackupPrecondition,
  databaseBackupBlocker,
  Launcher,
  main,
  readDatabaseBackupCondition,
  readServiceEnvironment,
  type BackupSpaceProbe,
  readServiceState,
  registerServiceTask,
  serviceLauncherIsRunning,
  serviceLauncherIsServing,
  serviceLauncherLockPath,
  stateDirOwned,
  WAL_PIN_STDOUT_MAX_CHARS,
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
  serviceStateHasPendingUpdate,
} from "./cloud/serviceProtocol.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);
const spawnListeners = vi.hoisted(() => new Set<(child: NodeChildProcess.ChildProcess) => void>());

const failRm = vi.hoisted(() => ({ path: undefined as string | undefined }));
const failMkdirUnder = vi.hoisted(() => ({ dir: undefined as string | undefined }));
const failOpenUnder = vi.hoisted(() => ({ dir: undefined as string | undefined }));
const failLstatPath = vi.hoisted(() => ({ path: undefined as string | undefined }));
const observedWriteStreamPaths = vi.hoisted((): Array<string> => []);
const createReadStreamHook = vi.hoisted(() => ({
  current: undefined as ((source: string) => NodeJS.ReadableStream | undefined) | undefined,
}));

const slowRm = vi.hoisted(() => ({
  path: undefined as string | undefined,
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  const createReadStream: typeof actual.createReadStream = (path, options) => {
    const hooked = createReadStreamHook.current?.(String(path));
    if (hooked !== undefined) return hooked as NodeFS.ReadStream;
    return actual.createReadStream(path, options as Parameters<typeof actual.createReadStream>[1]);
  };
  const createWriteStream: typeof actual.createWriteStream = (path, options) => {
    observedWriteStreamPaths.push(String(path));
    return actual.createWriteStream(
      path,
      options as Parameters<typeof actual.createWriteStream>[1],
    );
  };
  return { ...actual, createReadStream, createWriteStream };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const mkdir = ((...args: Parameters<typeof actual.mkdir>) => {
    const [target] = args;
    const dir = failMkdirUnder.dir;
    const targetText = String(target);
    if (
      dir !== undefined &&
      targetText !== dir &&
      (targetText.startsWith(`${dir}/`) || targetText.startsWith(`${dir}\\`))
    ) {
      return Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    }
    return actual.mkdir(...args);
  }) as typeof actual.mkdir;
  const open = ((...args: Parameters<typeof actual.open>) => {
    const [target, flags] = args;
    const dir = failOpenUnder.dir;
    const targetText = String(target);
    const writeLike =
      typeof flags === "string" ? flags !== "r" : typeof flags === "number" ? flags !== 0 : false;
    if (
      writeLike &&
      dir !== undefined &&
      (targetText.startsWith(`${dir}/`) || targetText.startsWith(`${dir}\\`))
    ) {
      return Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    }
    return actual.open(...args);
  }) as typeof actual.open;
  const lstat = ((...args: Parameters<typeof actual.lstat>) => {
    const [target] = args;
    if (failLstatPath.path !== undefined && String(target) === failLstatPath.path) {
      return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
    }
    return actual.lstat(...args);
  }) as typeof actual.lstat;
  const rm: typeof actual.rm = async (path, options) => {
    if (path === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return path === failRm.path
      ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
      : actual.rm(path, options);
  };
  return { ...actual, lstat, mkdir, open, rm };
});

const walPinScript = vi.hoisted(() => ({ current: undefined as string | undefined }));
const walHeaderInspectHandler = vi.hoisted(() => ({
  current: undefined as
    | ((callIndex: number) => string | { readonly immediateStdout: string } | undefined)
    | undefined,
  calls: 0,
}));
const cpExecHandler = vi.hoisted(() => ({
  current: undefined as ((args: ReadonlyArray<string>) => string | undefined) | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const execFile = (...args: Parameters<typeof actual.execFile>) => {
    const [command, argv] = args;
    if (
      cpExecHandler.current !== undefined &&
      Array.isArray(argv) &&
      (command === "cp" || (argv.includes("__wal-pin") && argv.includes("--clone-file")))
    ) {
      const script = cpExecHandler.current(argv);
      if (script !== undefined) {
        const nextArgs = [...args] as Parameters<typeof actual.execFile>;
        nextArgs[0] = process.execPath;
        nextArgs[1] = ["-e", script];
        return actual.execFile(...nextArgs);
      }
    }
    if (
      walHeaderInspectHandler.current !== undefined &&
      Array.isArray(argv) &&
      argv.includes("__wal-pin") &&
      argv.includes("--inspect-header")
    ) {
      walHeaderInspectHandler.calls += 1;
      const handled = walHeaderInspectHandler.current(walHeaderInspectHandler.calls);
      if (handled !== undefined) {
        if (typeof handled === "object") {
          const callback = args.find((arg) => typeof arg === "function") as
            | ((
                error: NodeChildProcess.ExecFileException | null,
                stdout: string,
                stderr: string,
              ) => void)
            | undefined;
          if (callback !== undefined) {
            queueMicrotask(() => callback(null, handled.immediateStdout, ""));
            return { kill: () => true } as unknown as NodeChildProcess.ChildProcess;
          }
        } else {
          const nextArgs = [...args] as Parameters<typeof actual.execFile>;
          nextArgs[1] = ["-e", handled];
          return actual.execFile(...nextArgs);
        }
      }
    }
    return actual.execFile(...args);
  };
  for (const symbol of Object.getOwnPropertySymbols(actual.execFile)) {
    const descriptor = Object.getOwnPropertyDescriptor(actual.execFile, symbol);
    if (descriptor !== undefined) Object.defineProperty(execFile, symbol, descriptor);
  }
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const [, argv, options] = args;
    const child =
      walPinScript.current !== undefined &&
      Array.isArray(argv) &&
      argv.includes("__wal-pin") &&
      !argv.includes("--inspect-header") &&
      !argv.includes("--clone-file")
        ? actual.spawn(process.execPath, ["-e", walPinScript.current], options ?? {})
        : actual.spawn(...args);
    spawnedChildren.push(child);
    for (const listener of spawnListeners) listener(child);
    return child;
  };
  return {
    ...actual,
    execFile: execFile as typeof actual.execFile,
    spawn: spawn as typeof actual.spawn,
  };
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
        conhostPath: "conhost.exe",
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

      assert.equal(yield* fs.readFileString(unitPath), render("1.1.0"));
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

        assert.equal(yield* fs.readFileString(unitPath), render("1.1.0"));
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
        const { launcher, served, running } = yield* launcherHandOff({
          "1.1.0": "process.exit(1);",
        });
        assert.equal(yield* Effect.promise(() => served), "1.1.0");
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
      }),
  );

  fakeRuntimeIt(
    "restarts the service when the new launcher fails, then keeps the old launcher for that release",
    () =>
      Effect.gen(function* () {
        const { fs, ranPath, served, relaunch, running } = yield* launcherHandOff({
          "1.1.0": probeThenRun(`${recordRun} process.exit(1);`),
        });
        // Serving here would mean the launcher resumed beside processes the failed one may have left.
        // "stopped" exits 0, which also ends a released parent launcher instead of resuming it.
        const firstRun = yield* Effect.promise(() =>
          Promise.race([running, served.then((version) => `served:${version}`)]),
        );
        assert.equal(firstRun, "stopped");
        yield* fs.remove(ranPath("1.1.0"));

        const restarted = yield* Effect.promise(relaunch);
        assert.equal(yield* Effect.promise(() => served), "1.1.0");
        assert.isFalse(yield* fs.exists(ranPath("1.1.0")));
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
        const expected = renderBootServiceUnit(
          unitPlan(root, unitVersion === "1.0.0" ? "1.1.0" : unitVersion),
        );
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

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);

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
        renderBootServiceUnit(unitPlan(alias, "1.1.0")),
      );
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
      const childSource = `
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
assert.equal(context.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
if (context.update?.status === "pending") {
  const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
  assert.equal(state.activeVersion, "1.0.0");
  assert.equal(state.update.status, "pending");
  ${
    missingUnit
      ? `assert.equal(existsSync(${JSON.stringify(unit.path)}), false);`
      : `assert.equal(readFileSync(${JSON.stringify(unit.path)}, "utf8"), ${JSON.stringify(unit.loadedContents)});`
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
          { userId: "PC\\theo", homeDir: "C:\\Users\\theo", conhostPath: "conhost.exe" },
        ),
    },
  ])(
    "commits and repoints $name only after the trial reports prepared",
    ({ render, legacyInstall }) =>
      Effect.gen(function* () {
        const { fs, root, unit } = yield* commitUpdate(render, false, legacyInstall);
        const expected = render(unitPlan(root, "1.1.0"));
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 1);
      }),
  );

  fakeRuntimeIt(
    "keeps a durable commit through unit failure and retries a failed reload on restart",
    () =>
      Effect.gen(function* () {
        const { fs, root, unit, recover } = yield* commitUpdate(renderBootServiceUnit, true);
        assert.equal(unit.reloads, 0);
        const original = renderBootServiceUnit(unitPlan(root, "1.0.0"));
        const expected = renderBootServiceUnit(unitPlan(root, "1.1.0"));
        assert.equal(unit.loadedContents, original);
        yield* fs.writeFileString(unit.path, original);
        unit.failReload = true;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.reloads, 1);
        assert.equal(unit.loadedContents, original);

        unit.failReload = false;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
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
        renderBootServiceUnit(unitPlan(root, "1.0.0")),
      );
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

  fakeRuntimeIt(
    "fails the update with db-pin-timeout when the WAL pin does not answer before the start deadline",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-walpin-timeout-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const trialMarker = path.join(root, "trial-started");
        const logPath = path.join(root, "launcher.log");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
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
        const logFd = NodeFS.openSync(logPath, "a");
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.closeSync(logFd)));
        const encoded = JSON.stringify({ databasePath, trialMarker });
        const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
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
          {
            walPinWaitMs: 1_500,
            walPinStartTimeoutMs: 50,
            output: logFd,
          },
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepInclude(state.update, { status: "failed", reason: "db-pin-timeout" });
        assert.equal(state.activeVersion, "1.0.0");
        assert.isFalse(yield* fs.exists(trialMarker));
        assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
        const log = yield* fs.readFileString(logPath);
        assert.include(log, "(db-pin-timeout)");
        assert.include(log, "The WAL pin did not answer within 50 ms.");
      }),
  );

  fakeRuntimeEach(["during-trial", "mid-trial-restart"] as const)(
    "records db-pin-rollback-failed, retains recovery state, and refuses to boot until restored (%s)",
    (phase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-pin-rollback-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const trialMarker = path.join(root, "trial-started");
        const activeBootAfterFailureMarker = path.join(root, "active-booted-after-failure");
        const logPath = path.join(root, "launcher.log");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
        seed.close();
        const logFd = NodeFS.openSync(logPath, "a");
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.closeSync(logFd)));
        const encoded = JSON.stringify({
          root,
          databasePath,
          trialMarker,
          activeBootAfterFailureMarker,
        });
        const childSource = `
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO t VALUES (2);");
  db.close();
  const pinRecord = JSON.parse(
    readFileSync(paths.root + "/runtime/db-backup/" + context.update.id + "/wal-pin.json", "utf8"),
  );
  const moved = new Date(pinRecord.mtimeMs + 10_000);
  utimesSync(paths.databasePath, moved, moved);
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  writeFileSync(paths.activeBootAfterFailureMarker, JSON.stringify(context.update));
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
        if (phase === "mid-trial-restart") {
          const backupDir = path.join(root, "runtime", "db-backup", "update-1");
          yield* fs.makeDirectory(backupDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(backupDir, "wal-pin.json"),
            JSON.stringify({ size: 1, mtimeMs: 1 }),
          );
          yield* fs.writeFileString(`${databasePath}-wal`, "uncheckpointed trial wal");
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
        } else {
          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.0.0",
            }),
          );
        }

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { output: logFd },
        );
        const failure = yield* Effect.promise(() =>
          launcher.run().then(
            () => new Error("launcher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(failure.message, "The database file changed during the update trial");

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepInclude(state.update, { status: "failed", reason: "db-pin-rollback-failed" });
        assert.equal(state.activeVersion, "1.0.0");
        assert.equal(yield* fs.exists(trialMarker), phase === "during-trial");
        assert.isFalse(yield* fs.exists(activeBootAfterFailureMarker));
        assert.isTrue(yield* fs.exists(`${databasePath}-wal`));
        const updateId = state.update?.id;
        assert.isDefined(updateId);
        const backupDir = path.join(root, "runtime", "db-backup", updateId);
        assert.isTrue(yield* fs.exists(path.join(backupDir, "wal-pin.json")));
        assert.isTrue(yield* fs.exists(path.join(backupDir, ".restore-pending")));
        const log = yield* fs.readFileString(logPath);
        assert.include(log, "(db-pin-rollback-failed)");
        assert.include(log, "Keeping recovery state; refusing to start");

        // A restarted launcher still refuses to boot 1.0.0 while the unverified recovery marker remains.
        const secondLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { output: logFd },
        );
        const secondFailure = yield* Effect.promise(() =>
          secondLauncher.run().then(
            () => new Error("second launcher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(secondFailure.message, "The database file changed during the update trial");
        assert.isFalse(yield* fs.exists(activeBootAfterFailureMarker));
        assert.isTrue(yield* fs.exists(path.join(backupDir, "wal-pin.json")));
        assert.isTrue(yield* fs.exists(path.join(backupDir, ".restore-pending")));

        // Once the main database metadata matches the pin record again, recovery finishes rollback and boots 1.0.0.
        const currentStat = yield* Effect.promise(() => NodeFSP.stat(databasePath));
        yield* fs.writeFileString(
          path.join(backupDir, "wal-pin.json"),
          JSON.stringify({ size: currentStat.size, mtimeMs: currentStat.mtimeMs }),
        );
        const thirdLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { output: logFd },
        );
        yield* Effect.promise(() =>
          thirdLauncher.run().then(
            () => Promise.reject(new Error("third launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.isTrue(yield* fs.exists(activeBootAfterFailureMarker));
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
      }),
  );

  fakeRuntimeEach([
    { stream: "stdout", preserved: "🔐", dropped: "🔒" },
    { stream: "stderr", preserved: "🔥", dropped: "🧯" },
  ] as const)(
    "truncates WAL pin $stream diagnostics without splitting UTF-8 sequences or UTF-16 surrogate pairs",
    ({ stream, preserved, dropped }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-walpin-utf8-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x);");
        seed.close();
        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update === undefined) {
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

        const script =
          stream === "stdout"
            ? `
const payload = Buffer.from("🔐" + "x".repeat(197) + "🔒after\\n", "utf8");
process.stdout.write(payload.subarray(0, 2));
setTimeout(() => process.stdout.write(payload.subarray(2)), 15);
`
            : `
const payload = Buffer.from("🧯" + "e".repeat(1997) + "🔥", "utf8");
const split = payload.length - 2;
process.stderr.write(payload.subarray(0, split));
setTimeout(() => {
  process.stderr.write(payload.subarray(split));
  process.exit(1);
}, 15);
`;
        const captured: Array<string> = [];
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            walPinScript.current = script;
            return vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              captured.push(
                typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
              );
              return true;
            });
          }),
          (spy) =>
            Effect.sync(() => {
              walPinScript.current = undefined;
              spy.mockRestore();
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
        assert.deepInclude(state.update, { status: "failed", reason: "db-pin-failed" });
        const log = captured.join("");
        assert.isTrue(
          captured.every((entry) => entry.isWellFormed()),
          "expected every logged string to be well-formed UTF-16",
        );
        assert.notInclude(log, "\uFFFD");
        assert.notMatch(log, /\\ud[89abcef][0-9a-f]{2}/i);
        assert.include(log, preserved);
        assert.notInclude(log, dropped);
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
      const replyPath = path.join(root, "rejection.json");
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
      writeFileSync(paths.replyPath, JSON.stringify(message));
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

      const reply = JSON.parse(yield* fs.readFileString(replyPath)) as {
        readonly reason: string;
        readonly code?: string;
        readonly neededFreeBytes?: number;
      };
      return {
        reason: reply.reason,
        code: reply.code,
        neededFreeBytes: reply.neededFreeBytes,
        trialStarted: yield* fs.exists(trialMarker),
        state: yield* Effect.promise(() => readServiceState(statePath)),
      };
    });

  fakeRuntimeIt("refuses a backup that cannot fit and leaves the server running", () =>
    Effect.gen(function* () {
      const { reason, code, neededFreeBytes, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.resolve(0),
        avoidsFullCopy: () => Promise.resolve(true),
      });

      assert.include(reason, "Not enough free disk space");
      assert.include(reason, "The server was not stopped");
      assert.equal(code, "db-backup-space");
      assert.isAbove(neededFreeBytes ?? 0, 0);
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  fakeRuntimeIt("refuses the update when free space cannot be checked", () =>
    Effect.gen(function* () {
      const { reason, code, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.reject(new Error("statfs unavailable")),
      });

      assert.include(
        reason,
        "Could not check that the database backup fits before updating: statfs unavailable",
      );
      assert.equal(code, "db-backup-failed");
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

  it.effect(
    "checks database backup preconditions before draining and reads backup conditions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-precondition-",
        });
        const databasePath = path.join(root, "userdata", "state.sqlite");

        assert.isUndefined(
          yield* Effect.promise(() => checkDatabaseBackupPrecondition(root, databasePath)),
        );

        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const writer = new NodeSqlite.DatabaseSync(databasePath);
        writer.exec(
          "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x); INSERT INTO t VALUES (1);",
        );
        writer.close();

        assert.isUndefined(
          yield* Effect.promise(() =>
            checkDatabaseBackupPrecondition(root, databasePath, {
              backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
            }),
          ),
        );

        const busyWriter = new NodeSqlite.DatabaseSync(databasePath);
        busyWriter.exec("PRAGMA wal_autocheckpoint = 0;");
        const reader = new NodeSqlite.DatabaseSync(databasePath);
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM t").get();
        let readerOpen = true;
        const closeReader = () => {
          if (!readerOpen) return;
          readerOpen = false;
          reader.close();
        };
        yield* Effect.addFinalizer(() => Effect.sync(closeReader));
        busyWriter.exec("INSERT INTO t VALUES (2)");
        busyWriter.close();

        const busy = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
            walPinWaitMs: 100,
          }),
        );
        assert.equal(busy?.code, "db-pin-busy");
        assert.include(busy?.reason ?? "", "db-pin-busy");

        const beforeCheckpoint = yield* Effect.promise(() =>
          readDatabaseBackupCondition(root, databasePath, {
            readFreeBytes: () => Promise.resolve(4 * 1024 ** 3),
          }),
        );
        closeReader();
        const checkpointer = new NodeSqlite.DatabaseSync(databasePath);
        checkpointer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
        checkpointer.close();
        const afterCheckpoint = yield* Effect.promise(() =>
          readDatabaseBackupCondition(root, databasePath, {
            readFreeBytes: () => Promise.resolve(4 * 1024 ** 3),
          }),
        );
        assert.isNotNull(beforeCheckpoint.dbSizeBytes);
        assert.isNotNull(afterCheckpoint.dbSizeBytes);
        assert.isBelow(afterCheckpoint.dbSizeBytes!, beforeCheckpoint.dbSizeBytes!);
        assert.equal(afterCheckpoint.freeBytes, 4 * 1024 ** 3);
      }),
  );

  fakeRuntimeIt(
    "preserves committed WAL writes across abrupt server exit when probing backup preconditions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-durability-",
        });
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const scriptPath = path.join(root, "live-server.mjs");
        const launcherModuleUrl = new URL("./serviceLauncher.ts", import.meta.url).href;
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(
          scriptPath,
          `
import { DatabaseSync } from "node:sqlite";
import { checkDatabaseBackupPrecondition, databaseBackupBlocker } from ${JSON.stringify(launcherModuleUrl)};

const [baseDir, dbPath] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 0;");
db.exec("CREATE TABLE durability (id INTEGER PRIMARY KEY);");
db.exec("INSERT INTO durability (id) VALUES (1);");

const spaceFailure = await databaseBackupBlocker(baseDir, dbPath, {
  readFreeBytes: () => Promise.resolve(2 * 1024 ** 3),
});
if (spaceFailure !== undefined) throw new Error(spaceFailure);

const preconditionFailure = await checkDatabaseBackupPrecondition(baseDir, dbPath, {
  backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
});
if (preconditionFailure !== undefined) throw new Error(preconditionFailure.reason);

db.exec("INSERT INTO durability (id) VALUES (2);");
process.stdout.write("ready\\n");
setInterval(() => {}, 1_000);
`,
        );

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const server = NodeChildProcess.spawn(
                process.execPath,
                ["--experimental-strip-types", scriptPath, root, databasePath],
                { stdio: ["ignore", "pipe", "pipe"] },
              );
              let stdout = "";
              let stderr = "";
              let ready = false;
              server.stdout.setEncoding("utf8");
              server.stderr.setEncoding("utf8");
              server.stderr.on("data", (chunk: string) => {
                stderr += chunk;
              });
              server.stdout.on("data", (chunk: string) => {
                stdout += chunk;
                if (!ready && stdout.includes("ready\n")) {
                  ready = true;
                  server.kill("SIGKILL");
                }
              });
              server.once("error", reject);
              server.once("close", (code, signal) => {
                if (ready && signal === "SIGKILL") resolve();
                else
                  reject(
                    new Error(
                      `live server exited early (${String(code ?? signal)}): ${stderr || stdout}`,
                    ),
                  );
              });
            }),
        );

        const reopened = new NodeSqlite.DatabaseSync(databasePath);
        try {
          const rows = reopened
            .prepare("SELECT id FROM durability ORDER BY id")
            .all()
            .map((row) => Number(row.id));
          assert.deepEqual(rows, [1, 2]);
        } finally {
          reopened.close();
        }
      }),
  );

  fakeRuntimeIt(
    "finishes an interrupted pinned rollback on recovery instead of restarting the failed candidate",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-pinned-interrupt-",
        });
        const crashRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-pinned-crash-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const db = new NodeSqlite.DatabaseSync(databasePath);
        db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY);");
        db.exec("INSERT INTO items (id) VALUES (1);");
        db.close();

        const childSource = `
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  const baseDir = dirname(dirname(context.update.dbPath));
  writeFileSync(join(baseDir, "trial-started"), "started");
  const trialDb = new DatabaseSync(context.update.dbPath);
  trialDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO items (id) VALUES (2);");
  trialDb.close();
  process.exit(1);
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
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const pausedAtWalRemoval = Promise.withResolvers<void>();
        const resumeWalRemoval = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            slowRm.path = `${databasePath}-wal`;
            slowRm.started = () => pausedAtWalRemoval.resolve();
            slowRm.wait = resumeWalRemoval.promise;
          }),
          () =>
            Effect.sync(() => {
              slowRm.path = undefined;
              slowRm.started = undefined;
              slowRm.wait = undefined;
              resumeWalRemoval.resolve();
            }),
        );

        const firstLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const firstRun = firstLauncher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        );
        yield* Effect.promise(() => pausedAtWalRemoval.promise);

        // Before -wal is unlinked, restoreDatabaseBackup must already have persisted .restore-pending.
        const midRollbackState = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(midRollbackState.update?.status, "pending");
        const updateId = midRollbackState.update?.id;
        assert.isDefined(updateId);
        const liveBackupDir = path.join(root, "runtime", "db-backup", updateId);
        assert.isTrue(yield* fs.exists(path.join(liveBackupDir, "wal-pin.json")));
        assert.isTrue(yield* fs.exists(path.join(liveBackupDir, ".restore-pending")));

        // Snapshot that exact on-disk rollback state into crashRoot with -wal removed, before terminal state is written.
        yield* Effect.promise(() =>
          NodeFSP.cp(path.join(root, "runtime"), path.join(crashRoot, "runtime"), {
            recursive: true,
          }),
        );
        const crashDatabasePath = path.join(crashRoot, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(crashDatabasePath), { recursive: true });
        yield* Effect.promise(() => NodeFSP.link(databasePath, crashDatabasePath));
        const crashStatePath = path.join(crashRoot, "runtime", "service-state.json");
        const crashTrialMarker = path.join(crashRoot, "trial-started");
        yield* Effect.promise(() =>
          writeServiceState(crashStatePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: updateId,
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: crashDatabasePath,
              status: "pending",
            },
          }),
        );

        resumeWalRemoval.resolve();
        yield* Effect.promise(() => firstRun);

        const recoveryLauncher = new Launcher(
          crashRoot,
          yield* Effect.promise(() => readServiceState(crashStatePath)),
        );
        yield* Effect.promise(() =>
          recoveryLauncher.run().then(
            () => Promise.reject(new Error("recovery launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        assert.isFalse(yield* fs.exists(crashTrialMarker));
        assert.isFalse(yield* fs.exists(path.join(crashRoot, "runtime", "db-backup", updateId)));
        const recoveredState = yield* Effect.promise(() => readServiceState(crashStatePath));
        assert.equal(recoveredState.activeVersion, "1.0.0");
        assert.deepInclude(recoveredState.update, {
          id: updateId,
          status: "failed",
          reason: "rollback-interrupted",
        });
      }),
  );

  fakeRuntimeEach(["timeout", "left-wal"] as const)(
    "fails closed without copying a 16 GiB database when snapshot header inspection hits %s",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-header-failclosed-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const trialMarker = path.join(root, "trial-started");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const db = new NodeSqlite.DatabaseSync(databasePath);
        db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY);");
        db.close();
        // 16 GiB sparse file with 2 GiB free passes WAL-pin headroom (1.6 GiB) but cannot fit a copy (16.8 GiB).
        yield* Effect.promise(() => NodeFSP.truncate(databasePath, 16 * 1024 ** 3));
        if (scenario === "left-wal") {
          // nlink > 1 also disables APFS clone eligibility on macOS so every OS/filesystem takes the non-clone path.
          yield* Effect.promise(() => NodeFSP.link(databasePath, `${databasePath}.pinlink`));
        }

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            walHeaderInspectHandler.calls = 0;
            walHeaderInspectHandler.current = (callIndex) =>
              callIndex === 1
                ? scenario === "timeout"
                  ? { immediateStdout: "wal\n" }
                  : undefined
                : scenario === "timeout"
                  ? "setInterval(() => {}, 1_000);"
                  : 'process.stdout.write("non-wal\\n");';
            cpExecHandler.current = () => "process.exit(1);";
          }),
          () =>
            Effect.sync(() => {
              walHeaderInspectHandler.current = undefined;
              walHeaderInspectHandler.calls = 0;
              cpExecHandler.current = undefined;
            }),
        );

        const childSource = `
import { writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(${JSON.stringify(trialMarker)}, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message?.type === "update-rejected") {
      console.error("Unexpected update-rejected:", JSON.stringify(message));
      process.exit(2);
    }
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

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            ...(scenario === "timeout" ? { walPinHeaderInspectTimeoutMs: 200 } : {}),
            backupSpaceProbe: {
              readFreeBytes: () => Promise.resolve(2 * 1024 ** 3),
            },
          },
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        assert.isFalse(yield* fs.exists(trialMarker));
        assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.0.0");
        assert.deepInclude(state.update, {
          status: "failed",
          reason: scenario === "timeout" ? "db-backup-failed" : "db-backup-space",
        });
      }),
  );

  fakeRuntimeIt(
    "refuses to fall back to an unchecked full copy when a clone-only snapshot cannot clone",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-clone-only-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const trialMarker = path.join(root, "trial-started");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "non-wal-sqlite-payload");
        // 16 GiB sparse non-WAL database with 2 GiB free fits clone headroom (1.6 GiB) only, not a full copy (16.8 GiB).
        yield* Effect.promise(() => NodeFSP.truncate(databasePath, 16 * 1024 ** 3));

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            cpExecHandler.current = () => "process.exit(1);";
          }),
          () =>
            Effect.sync(() => {
              cpExecHandler.current = undefined;
            }),
        );

        const childSource = `
import { writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(${JSON.stringify(trialMarker)}, "started");
  process.exit(1);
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
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        let avoidsCalls = 0;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            backupSpaceProbe: {
              readFreeBytes: () => Promise.resolve(2 * 1024 ** 3),
              avoidsFullCopy: () => {
                avoidsCalls += 1;
                return Promise.resolve(true);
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

        assert.equal(avoidsCalls, 1);
        assert.isFalse(yield* fs.exists(trialMarker));
        assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.0.0");
        assert.deepInclude(state.update, {
          status: "failed",
          reason: "db-backup-space",
        });
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "bounds and cancels stalled Linux reflink clone probes and cleans up probe files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-clone-probe-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupRoot = path.join(root, "runtime", "db-backup");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "non-wal-sqlite-payload");
        yield* Effect.promise(() => NodeFSP.truncate(databasePath, 16 * 1024 ** 3));

        const probeStarted = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            cpExecHandler.current = (argv) => {
              const dest = argv.at(-1);
              if (dest !== undefined) NodeFS.writeFileSync(dest, "probe");
              return "setInterval(() => {}, 1_000);";
            };
          }),
          () =>
            Effect.sync(() => {
              cpExecHandler.current = undefined;
            }),
        );

        // 1. Timeout fails closed as db-backup-failed and cleans up temporary .clone-probe-* files.
        const timedOut = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            cloneProbeTimeoutMs: 100,
            backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
          }),
        );
        assert.equal(timedOut?.code, "db-backup-failed");
        assert.include(timedOut?.diagnostic ?? "", "Timed out probing copy-on-write clone support");
        assert.deepEqual(yield* fs.readDirectory(backupRoot), []);

        // 2. Stopping the launcher cancels an in-flight post-stop clone probe without hanging or leaking probe files.
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            "setInterval(() => {}, 1_000);\n",
          );
        }
        const pendingState = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "u-clone-cancel",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending" as const,
          },
        };
        yield* Effect.promise(() => writeServiceState(statePath, pendingState));
        cpExecHandler.current = (argv) => {
          const dest = argv.at(-1);
          if (dest !== undefined) NodeFS.writeFileSync(dest, "probe");
          probeStarted.resolve();
          return "setInterval(() => {}, 1_000);";
        };
        const launcher = new Launcher(root, pendingState, {
          cloneProbeTimeoutMs: 30_000,
          backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
        });
        const running = launcher.run();
        yield* Effect.promise(() => probeStarted.promise);
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);

        assert.deepEqual(yield* fs.readDirectory(backupRoot), []);
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pendingState);
      }),
  );

  it.effect("probes backup recovery free space on runtime/db-backup rather than baseDir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-service-launcher-separate-vol-",
      });
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const backupRoot = path.join(root, "runtime", "db-backup");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "not-wal-database-contents");
      const probe: BackupSpaceProbe = {
        readFreeBytes: (directory) =>
          Promise.resolve(directory === backupRoot ? 1 : 10 * 1024 ** 3),
        avoidsFullCopy: () => Promise.resolve(false),
      };

      const failure = yield* Effect.promise(() =>
        checkDatabaseBackupPrecondition(root, databasePath, { backupSpaceProbe: probe }),
      );
      assert.equal(failure?.code, "db-backup-space");

      const condition = yield* Effect.promise(() =>
        readDatabaseBackupCondition(root, databasePath, probe),
      );
      assert.equal(condition.freeBytes, 1);

      // An inaccessible or uncreatable backup mount reports unknown free space rather than baseDir's volume.
      const unmountedRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-service-launcher-unmounted-backup-",
      });
      const unmountedDbPath = path.join(unmountedRoot, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(unmountedDbPath), { recursive: true });
      yield* fs.writeFileString(unmountedDbPath, "not-wal-database-contents");
      yield* fs.writeFileString(path.join(unmountedRoot, "runtime"), "blocks-mkdir");
      let parentVolumeProbes = 0;
      const unmountedCondition = yield* Effect.promise(() =>
        readDatabaseBackupCondition(unmountedRoot, unmountedDbPath, {
          readFreeBytes: () => {
            parentVolumeProbes += 1;
            return Promise.resolve(12 * 1024 ** 3);
          },
        }),
      );
      assert.equal(parentVolumeProbes, 0);
      assert.equal(unmountedCondition.freeBytes, null);
    }),
  );

  it.effect(
    "bounds pre-newline WAL pin stdout and omits raw diagnostics from public precondition reasons",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-stdout-cap-",
        });
        const databasePath = path.join(root, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const db = new NodeSqlite.DatabaseSync(databasePath);
        db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x);");
        db.close();

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            walPinScript.current = `process.stdout.write("x".repeat(${WAL_PIN_STDOUT_MAX_CHARS + 512})); setInterval(() => {}, 1_000);`;
          }),
          () =>
            Effect.sync(() => {
              walPinScript.current = undefined;
            }),
        );

        const failure = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
            walPinStartTimeoutMs: 5_000,
          }),
        );
        assert.equal(failure?.code, "db-pin-failed");
        assert.include(failure?.diagnostic ?? "", `exceeded ${WAL_PIN_STDOUT_MAX_CHARS}`);
        assert.notInclude(failure?.reason ?? "", root);
        assert.notInclude(failure?.reason ?? "", "exceeded");
        assert.notInclude(failure?.reason ?? "", "at ");
        assert.notInclude(failure?.reason ?? "", "Node.js");
      }),
  );

  it.effect(
    "rejects unwritable backup directories across WAL preflight, space checks, and recovery probes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-unwritable-backup-",
        });
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupRoot = path.join(root, "runtime", "db-backup");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.makeDirectory(backupRoot, { recursive: true });
        const db = new NodeSqlite.DatabaseSync(databasePath);
        db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
        db.close();

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            failMkdirUnder.dir = backupRoot;
          }),
          () =>
            Effect.sync(() => {
              failMkdirUnder.dir = undefined;
            }),
        );

        const walPreflight = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            backupSpaceProbe: { readFreeBytes: () => Promise.resolve(8 * 1024 ** 3) },
          }),
        );
        assert.equal(walPreflight?.code, "db-backup-failed");

        const blockerError = yield* Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(8 * 1024 ** 3),
          }).then(
            () => undefined,
            (cause: unknown) => (cause as NodeJS.ErrnoException).code,
          ),
        );
        assert.equal(blockerError, "EACCES");

        const unwritableCondition = yield* Effect.promise(() =>
          readDatabaseBackupCondition(root, databasePath, {
            readFreeBytes: () => Promise.resolve(8 * 1024 ** 3),
          }),
        );
        assert.isNotNull(unwritableCondition.dbSizeBytes);
        assert.isNull(unwritableCondition.freeBytes);

        failMkdirUnder.dir = undefined;
        const writableCondition = yield* Effect.promise(() =>
          readDatabaseBackupCondition(root, databasePath, {
            readFreeBytes: () => Promise.resolve(8 * 1024 ** 3),
          }),
        );
        assert.equal(writableCondition.freeBytes, 8 * 1024 ** 3);
        const recoveredPreflight = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            backupSpaceProbe: { readFreeBytes: () => Promise.resolve(8 * 1024 ** 3) },
          }),
        );
        assert.isUndefined(recoveredPreflight);
      }),
  );

  it.effect(
    "calculates small-database neededFreeBytes from full-copy space rather than 1 GiB clone headroom",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-small-db-space-",
        });
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const mib = 1024 ** 2;
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* writeSparseFile(databasePath, 200 * mib);

        const blocked = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            backupSpaceProbe: {
              readFreeBytes: () => Promise.resolve(128 * mib),
              avoidsFullCopy: () => Promise.resolve(true),
            },
          }),
        );
        assert.equal(blocked?.code, "db-backup-space");
        assert.equal(blocked?.neededFreeBytes, Math.ceil(200 * mib * 1.05));

        const recovered = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, databasePath, {
            backupSpaceProbe: {
              readFreeBytes: () => Promise.resolve(512 * mib),
              avoidsFullCopy: () => Promise.resolve(true),
            },
          }),
        );
        assert.isUndefined(recovered);
      }),
  );

  fakeRuntimeIt(
    "fails WAL preflight cleanly without uncaught EPIPE when the helper dies right after pinning",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-walpin-epipe-",
        });
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const scriptPath = path.join(root, "preflight-epipe.mjs");
        const launcherModuleUrl = new URL("./serviceLauncher.ts", import.meta.url).href;
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        const db = new NodeSqlite.DatabaseSync(databasePath);
        db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
        db.close();

        yield* fs.writeFileString(
          scriptPath,
          `
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const realSpawn = cp.spawn;
let uncaught = null;
process.on("uncaughtException", (err) => {
  uncaught = err;
  console.error("UNCAUGHT:", err);
  process.exit(99);
});
process.on("unhandledRejection", (err) => {
  uncaught = err;
  console.error("UNHANDLED:", err);
  process.exit(98);
});

const scripts = [
  'process.stdout.write(\\'pinned:{"size":4096,"mtimeMs":1}\\\\n\\'); process.stdin.destroy(); process.exit(1);',
  'process.stdout.write(\\'pinned:{"size":4096,"mtimeMs":1}\\\\n\\'); process.stdin.destroy(); setTimeout(() => process.exit(1), 2);',
  'process.stdout.write(\\'pinned:{"size":4096,"mtimeMs":1}\\\\n\\'); process.exit(0);',
];
let turn = 0;
cp.spawn = (cmd, args, opts) => {
  if (Array.isArray(args) && args.includes("__wal-pin") && !args.includes("--inspect-header") && !args.includes("--clone-file")) {
    const chosen = scripts[turn++ % scripts.length];
    return realSpawn(process.execPath, ["-e", chosen], opts);
  }
  return realSpawn(cmd, args, opts);
};
syncBuiltinESMExports();

const { checkDatabaseBackupPrecondition } = await import(${JSON.stringify(launcherModuleUrl)});
const [baseDir, dbPath] = process.argv.slice(2);
for (let i = 0; i < 6; i++) {
  const result = await checkDatabaseBackupPrecondition(baseDir, dbPath, {
    backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
  });
  if (result?.code !== "db-pin-failed") {
    throw new Error("Expected db-pin-failed, got " + JSON.stringify(result));
  }
}
await new Promise((resolve) => setTimeout(resolve, 25));
if (uncaught !== null) {
  throw uncaught;
}
process.stdout.write("clean-epipe-check\\n");
`,
        );

        const output = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              NodeChildProcess.execFile(
                process.execPath,
                ["--experimental-strip-types", scriptPath, root, databasePath],
                { timeout: 30_000, maxBuffer: 64 * 1024 },
                (error, stdout, stderr) => {
                  if (error !== null) {
                    reject(new Error(`isolated preflight crashed: ${stderr || error.message}`));
                    return;
                  }
                  resolve(stdout);
                },
              );
            }),
        );
        assert.include(output, "clean-epipe-check");
      }),
  );

  it.effect("strictly fails the __wal-pin --clone-file helper without copying bytes on error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-service-launcher-strict-clone-",
      });
      const targetPath = path.join(root, "target.sqlite");
      const symlinkPath = path.join(root, "symlink.sqlite");
      const destinationPath = path.join(root, "destination.sqlite");
      yield* fs.writeFileString(targetPath, "sqlite-contents");
      if (HostProcess.Platform.defaultValue() !== "win32") {
        yield* fs.symlink(targetPath, symlinkPath);
      }
      const sourcePath =
        HostProcess.Platform.defaultValue() === "darwin" ? symlinkPath : targetPath;
      const binPath = yield* path.fromFileUrl(new URL("./bin.ts", import.meta.url));

      const exitCode = yield* Effect.promise(
        () =>
          new Promise<number | null>((resolve) => {
            NodeChildProcess.execFile(
              process.execPath,
              [
                "--experimental-strip-types",
                binPath,
                "__wal-pin",
                "--clone-file",
                sourcePath,
                destinationPath,
              ],
              { timeout: 15_000, windowsHide: true },
              (error) => {
                resolve(
                  error === null
                    ? 0
                    : typeof (error as { code?: unknown }).code === "number"
                      ? ((error as { code: number }).code ?? 1)
                      : 1,
                );
              },
            );
          }),
      );
      assert.equal(exitCode, 1);
      assert.isFalse(yield* fs.exists(destinationPath));
    }),
  );

  fakeRuntimeIt(
    "completes legitimate slow full copies past cloneProbeTimeoutMs and aborts in-flight full copies on stop",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-slow-copy-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupRoot = path.join(root, "runtime", "db-backup");
        const observedBackupPath = path.join(root, "observed-backup.txt");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "chunk-one-chunk-two");

        const childSource = `
import { readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(
    ${JSON.stringify(observedBackupPath)},
    readFileSync(${JSON.stringify(backupRoot)} + "/" + context.update.id + "/database", "utf8"),
  );
  writeFileSync(context.update.dbPath, "corrupted-by-trial");
  process.exit(1);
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
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        // 1. A legitimate full copy taking 3x cloneProbeTimeoutMs succeeds and restores intact.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            cpExecHandler.current = () => "process.exit(1);";
            createReadStreamHook.current = (source) => {
              if (source !== databasePath) return undefined;
              const stream = new NodeStream.PassThrough();
              stream.write("chunk-one-");
              // @effect-diagnostics-next-line globalTimers:off - outlives the launcher's real 40 ms cloneProbeTimeoutMs timer.
              setTimeout(() => {
                stream.end("chunk-two");
              }, 120);
              return stream;
            };
          }),
          () =>
            Effect.sync(() => {
              cpExecHandler.current = undefined;
              createReadStreamHook.current = undefined;
            }),
        );

        const slowCopyLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            cloneProbeTimeoutMs: 40,
            backupSpaceProbe: {
              readFreeBytes: () => Promise.resolve(1024 ** 3),
              avoidsFullCopy: () => Promise.resolve(false),
            },
          },
        );
        yield* Effect.promise(() =>
          slowCopyLauncher.run().then(
            () => Promise.reject(new Error("slowCopyLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(observedBackupPath), "chunk-one-chunk-two");
        assert.equal(yield* fs.readFileString(databasePath), "chunk-one-chunk-two");
        const afterRollback = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(afterRollback.update?.status, "rolled-back");

        // 2. Stopping the launcher after a full-copy transfer begins cancels the stream and cleans up partial files.
        const transferStarted = Promise.withResolvers<void>();
        let activeStream: NodeStream.PassThrough | undefined;
        createReadStreamHook.current = (source) => {
          if (source !== databasePath) return undefined;
          const stream = new NodeStream.PassThrough();
          activeStream = stream;
          stream.write("partial-bytes");
          transferStarted.resolve();
          return stream;
        };
        const pendingState = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "u-full-copy-cancel",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending" as const,
          },
        };
        yield* Effect.promise(() => writeServiceState(statePath, pendingState));
        const spawnsBeforeCancel = spawnedChildren.length;
        const cancelLauncher = new Launcher(root, pendingState, {
          backupSpaceProbe: {
            readFreeBytes: () => Promise.resolve(1024 ** 3),
            avoidsFullCopy: () => Promise.resolve(false),
          },
        });
        const running = cancelLauncher.run();
        yield* Effect.promise(() => transferStarted.promise);
        yield* Effect.promise(() => cancelLauncher.stop("SIGTERM"));
        yield* Effect.promise(() => running);

        assert.isTrue(activeStream?.destroyed ?? false);
        assert.equal(spawnedChildren.length, spawnsBeforeCancel);
        assert.deepEqual(yield* fs.readDirectory(backupRoot), []);
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pendingState);
      }),
  );

  fakeRuntimeEach(["mid-trial", "copied-rollback"] as const)(
    "retains durable recovery state in service-state.json when .restore-pending creation fails (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-marker-eacces-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupRoot = path.join(root, "runtime", "db-backup");
        const activeBootMarker = path.join(root, "active-booted");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });

        const childSource = `
import { writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "migrated-by-trial");
  process.send?.("trial-wrote");
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  writeFileSync(${JSON.stringify(activeBootMarker)}, "booted");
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

        if (scenario === "mid-trial") {
          const seed = new NodeSqlite.DatabaseSync(databasePath);
          seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
          seed.close();
          const stat = yield* Effect.promise(() => NodeFSP.stat(databasePath));
          const backupDir = path.join(backupRoot, "u-mid-eacces");
          yield* fs.makeDirectory(backupDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(backupDir, "wal-pin.json"),
            JSON.stringify({ size: stat.size, mtimeMs: stat.mtimeMs }),
          );
          yield* fs.writeFileString(`${databasePath}-wal`, "trial-wal-frames");
          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.0.0",
              update: {
                id: "u-mid-eacces",
                fromVersion: "1.0.0",
                targetVersion: "1.1.0",
                dbPath: databasePath,
                status: "pending",
              },
            }),
          );
          failOpenUnder.dir = backupDir;
        } else {
          yield* fs.writeFileString(databasePath, "before-trial");
          yield* Effect.promise(() =>
            writeServiceState(statePath, {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.0.0",
            }),
          );
          const listener = (child: NodeChildProcess.ChildProcess) =>
            child.on("message", (msg) => {
              if (msg === "trial-wrote") {
                failOpenUnder.dir = backupRoot;
              }
            });
          spawnListeners.add(listener);
          yield* Effect.addFinalizer(() => Effect.sync(() => spawnListeners.delete(listener)));
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            failOpenUnder.dir = undefined;
          }),
        );

        const firstLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const firstError = yield* Effect.promise(() =>
          firstLauncher.run().then(
            () => new Error("firstLauncher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(firstError.message, "EACCES");
        assert.isFalse(yield* fs.exists(activeBootMarker));

        const stateAfterFirst = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(stateAfterFirst.update?.status, "failed");
        assert.equal(
          stateAfterFirst.update !== undefined &&
            "restorePending" in stateAfterFirst.update &&
            stateAfterFirst.update.restorePending,
          true,
        );
        assert.isTrue(serviceStateHasPendingUpdate(yield* fs.readFileString(statePath)));
        const updateId = stateAfterFirst.update!.id;
        assert.isFalse(yield* fs.exists(path.join(backupRoot, updateId, ".restore-pending")));
        assert.isTrue(yield* fs.exists(path.join(backupRoot, updateId)));

        // Restarting while marker creation still fails refuses to boot 1.0.0 even without .restore-pending on disk.
        const secondLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const secondError = yield* Effect.promise(() =>
          secondLauncher.run().then(
            () => new Error("secondLauncher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(secondError.message, "EACCES");
        assert.isFalse(yield* fs.exists(activeBootMarker));

        // Once backupDir becomes writable again, recovery completes restoration, retires restorePending, and boots 1.0.0.
        failOpenUnder.dir = undefined;
        const thirdLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          thirdLauncher.run().then(
            () => Promise.reject(new Error("thirdLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.isTrue(yield* fs.exists(activeBootMarker));
        if (scenario === "copied-rollback") {
          assert.equal(yield* fs.readFileString(databasePath), "before-trial");
        } else {
          assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        }
        assert.isFalse(serviceStateHasPendingUpdate(yield* fs.readFileString(statePath)));
        assert.deepEqual(yield* fs.readDirectory(backupRoot), []);
      }),
  );

  fakeRuntimeIt(
    "preserves post-recovery writes when backup cleanup fails and rejects incomplete recovery snapshots",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-stale-marker-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupRoot = path.join(root, "runtime", "db-backup");
        const bootsPath = path.join(root, "boots.txt");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before-trial");

        const childSource = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "migrated-by-trial");
  process.exit(1);
} else {
  const current = readFileSync(${JSON.stringify(databasePath)}, "utf8");
  appendFileSync(${JSON.stringify(bootsPath)}, current + "\\n");
  if (current === "before-trial") {
    writeFileSync(${JSON.stringify(databasePath)}, "post-recovery-user-write");
  }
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
        const backupDir = path.join(backupRoot, "u-cleanup-fail");
        yield* fs.makeDirectory(backupDir, { recursive: true });
        yield* fs.writeFileString(path.join(backupDir, "database"), "before-trial");
        yield* fs.writeFileString(path.join(backupDir, ".restore-pending"), "1\n");
        yield* fs.writeFileString(databasePath, "migrated-by-trial");
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-cleanup-fail",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              restorePending: true,
              status: "pending",
            },
          }),
        );

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            failRm.path = backupDir;
          }),
          () =>
            Effect.sync(() => {
              failRm.path = undefined;
            }),
        );

        // 1. Recovery restores "before-trial", retires restorePending in service-state.json, fails rm(backupDir), and 1.0.0 writes "post-recovery-user-write".
        const firstLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          firstLauncher.run().then(
            () => Promise.reject(new Error("firstLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(databasePath), "post-recovery-user-write");
        assert.isTrue(yield* fs.exists(path.join(backupDir, ".restore-pending")));

        // 2. Restarting with the stale .restore-pending still on disk must NOT overwrite "post-recovery-user-write".
        failRm.path = undefined;
        const secondLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          secondLauncher.run().then(
            () => Promise.reject(new Error("secondLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(databasePath), "post-recovery-user-write");
        assert.equal(
          yield* fs.readFileString(bootsPath),
          "before-trial\npost-recovery-user-write\n",
        );
        assert.deepEqual(yield* fs.readDirectory(backupRoot), []);

        // 3. An incomplete recovery directory with only .restore-pending refuses startup without deleting livePath.
        const incompleteDir = path.join(backupRoot, "u-incomplete");
        yield* fs.makeDirectory(incompleteDir, { recursive: true });
        yield* fs.writeFileString(path.join(incompleteDir, ".restore-pending"), "1\n");
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-incomplete",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              restorePending: true,
              status: "failed",
              reason: "db-restore-failed",
            },
          }),
        );
        const incompleteLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const incompleteFailure = yield* Effect.promise(() =>
          incompleteLauncher.run().then(
            () => new Error("incompleteLauncher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(incompleteFailure.message, "incomplete");
        assert.equal(yield* fs.readFileString(databasePath), "post-recovery-user-write");
      }),
  );

  fakeRuntimeIt(
    "restores custom database paths despite corrupted .restore-pending and rejects invalid recovery dbPath state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rawRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-custom-dbpath-",
        });
        const root = yield* fs.realPath(rawRoot);
        const statePath = path.join(root, "runtime", "service-state.json");
        const defaultDbPath = path.join(root, "userdata", "statev2.sqlite");
        const customDbPath = path.join(root, "custom-data", "custom.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "u-custom");
        yield* fs.makeDirectory(path.dirname(defaultDbPath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(customDbPath), { recursive: true });
        yield* fs.makeDirectory(backupDir, { recursive: true });
        yield* fs.writeFileString(defaultDbPath, "default-statev2-untouched");
        yield* fs.writeFileString(customDbPath, "custom-migrated-by-trial");
        yield* fs.writeFileString(path.join(backupDir, "database"), "custom-before-trial");
        yield* fs.writeFileString(path.join(backupDir, ".restore-pending"), "{corrupt-truncated");

        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            "process.exit(0);\n",
          );
        }

        // Invalid, relative, or legacy-ambiguous dbPath on restorePending state is rejected at decode time.
        assert.isUndefined(
          decodeServiceState({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-bad",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              restorePending: true,
              status: "pending",
              failureReason: "db-restore-failed",
            },
          }),
        );
        assert.isUndefined(
          decodeServiceState({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-rel",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              restoreDbPath: "relative/custom.sqlite",
              restorePending: true,
              status: "pending",
              failureReason: "db-restore-failed",
            },
          }),
        );
        assert.isUndefined(
          decodeServiceState({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-ambiguous",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: customDbPath,
              restoreDbPath: customDbPath,
              restorePending: true,
              status: "pending",
            },
          }),
        );
        assert.isUndefined(
          decodeServiceState({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-legacy-failed",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: customDbPath,
              restorePending: true,
              status: "failed",
              reason: "db-restore-failed",
            },
          }),
        );

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-custom",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: customDbPath,
              restorePending: true,
              status: "failed",
              reason: "db-restore-failed",
            },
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
        assert.equal(yield* fs.readFileString(customDbPath), "custom-before-trial");
        assert.equal(yield* fs.readFileString(defaultDbPath), "default-statev2-untouched");
      }),
  );

  fakeRuntimeIt(
    "preserves hard-linked restore inodes across Linux reflinks and restores non-CoW full copies in place without temp copies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rawRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-inplace-restore-",
        });
        const root = yield* fs.realPath(rawRoot);
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const peerLinkPath = path.join(root, "userdata", "state.sqlite.peer");
        const backupRoot = path.join(root, "runtime", "db-backup");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before-trial");
        yield* Effect.promise(() => NodeFSP.link(databasePath, peerLinkPath));

        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            "process.exit(0);\n",
          );
        }

        // 1. Even when Linux cp --reflink=always would succeed, a hard-linked restore target overwrites in place so its peer shares the restored inode.
        const hardLinkBackupDir = path.join(backupRoot, "u-hardlink");
        yield* fs.makeDirectory(hardLinkBackupDir, { recursive: true });
        yield* fs.writeFileString(path.join(hardLinkBackupDir, "database"), "before-trial");
        yield* fs.writeFileString(databasePath, "migrated-in-place");

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            observedWriteStreamPaths.length = 0;
            cpExecHandler.current = (argv) => {
              const src = argv.at(-2);
              const dst = argv.at(-1);
              if (src !== undefined && dst !== undefined) {
                NodeFS.copyFileSync(src, dst);
              }
              return "process.exit(0);";
            };
          }),
          () =>
            Effect.sync(() => {
              cpExecHandler.current = undefined;
              observedWriteStreamPaths.length = 0;
            }),
        );

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-hardlink",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              restorePending: true,
              status: "failed",
              reason: "db-restore-failed",
            },
          }),
        );
        const hardLinkLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          hardLinkLauncher.run().then(
            () => Promise.reject(new Error("hardLinkLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(databasePath), "before-trial");
        assert.equal(yield* fs.readFileString(peerLinkPath), "before-trial");
        const [dbStat, peerStat] = yield* Effect.promise(() =>
          Promise.all([NodeFSP.stat(databasePath), NodeFSP.stat(peerLinkPath)]),
        );
        assert.equal(dbStat.ino, peerStat.ino);

        // 2. With nlink === 1 on a non-reflink filesystem, full-copy restoration writes directly to databasePath without allocating a temporary .copy-* file.
        yield* fs.remove(peerLinkPath);
        cpExecHandler.current = () => "process.exit(1);";
        observedWriteStreamPaths.length = 0;
        const singleLinkBackupDir = path.join(backupRoot, "u-inplace-budget");
        yield* fs.makeDirectory(singleLinkBackupDir, { recursive: true });
        yield* fs.writeFileString(path.join(singleLinkBackupDir, "database"), "restored-in-place");
        yield* fs.writeFileString(databasePath, "migrated-single-link");
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-inplace-budget",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              restorePending: true,
              status: "failed",
              reason: "db-restore-failed",
            },
          }),
        );
        const inPlaceLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          inPlaceLauncher.run().then(
            () => Promise.reject(new Error("inPlaceLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(databasePath), "restored-in-place");
        assert.deepEqual(observedWriteStreamPaths, [databasePath]);
      }),
  );

  fakeRuntimeIt(
    "cancels stalled restores on stop, classifies restore timeouts as db-restore-failed, clears timers on lstat error, and rejects premature WAL release acks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rawRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-restore-cancel-",
        });
        const root = yield* fs.realPath(rawRoot);
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "u-restore-ops");
        const backupFile = path.join(backupDir, "database");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.makeDirectory(backupDir, { recursive: true });
        yield* fs.writeFileString(backupFile, "clean-snapshot");
        yield* fs.writeFileString(databasePath, "migrated-live");
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            "process.exit(0);\n",
          );
        }

        const unrestoredState = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "u-restore-ops",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            restorePending: true as const,
            status: "failed" as const,
            reason: "db-restore-failed",
          },
        };
        yield* Effect.promise(() => writeServiceState(statePath, unrestoredState));

        // 1. stop("SIGTERM") aborts an in-flight restore immediately and preserves restorePending + snapshot.
        const restoreStarted = Promise.withResolvers<void>();
        let restoreStream: NodeStream.PassThrough | undefined;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            cpExecHandler.current = () => "process.exit(1);";
            createReadStreamHook.current = (source) => {
              if (source !== backupFile) return undefined;
              const stream = new NodeStream.PassThrough();
              restoreStream = stream;
              stream.write("partial");
              restoreStarted.resolve();
              return stream;
            };
          }),
          () =>
            Effect.sync(() => {
              cpExecHandler.current = undefined;
              createReadStreamHook.current = undefined;
              failLstatPath.path = undefined;
              walPinScript.current = undefined;
              vi.useRealTimers();
            }),
        );

        const stopLauncher = new Launcher(root, unrestoredState, { fullCopyTimeoutMs: 30_000 });
        const stopRun = stopLauncher.run();
        yield* Effect.promise(() => restoreStarted.promise);
        yield* Effect.promise(() => stopLauncher.stop("SIGTERM"));
        assert.equal(yield* Effect.promise(() => stopRun), "stopped");
        assert.isTrue(restoreStream?.destroyed ?? false);
        assert.isTrue(yield* fs.exists(backupFile));
        const afterStop = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepEqual(afterStop, unrestoredState);

        // 2. A stalled restore classifies its timeout as db-restore-failed (never db-backup-failed).
        createReadStreamHook.current = (source) =>
          source === backupFile ? new NodeStream.PassThrough() : undefined;
        const timeoutLauncher = new Launcher(root, unrestoredState, { fullCopyTimeoutMs: 60 });
        const timeoutErr = yield* Effect.promise(() =>
          timeoutLauncher.run().then(
            () => new Error("timeoutLauncher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(timeoutErr.message, "Timed out restoring");
        const afterTimeout = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepInclude(afterTimeout.update, {
          status: "failed",
          reason: "db-restore-failed",
          restorePending: true,
        });

        // 3. An lstat failure inside streamCopyDatabaseFile clears its timeout timer in finally.
        createReadStreamHook.current = undefined;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        failLstatPath.path = databasePath;
        const lstatLauncher = new Launcher(root, unrestoredState);
        yield* Effect.promise(() =>
          lstatLauncher.run().then(
            () => Promise.reject(new Error("lstatLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(vi.getTimerCount(), 0);
        failLstatPath.path = undefined;
        vi.useRealTimers();

        // 4. A helper emitting "released" before receiving the release command is rejected by WAL preflight.
        const walDbPath = path.join(root, "userdata", "wal-premature-ack.sqlite");
        const walDb = new NodeSqlite.DatabaseSync(walDbPath);
        walDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x);");
        walDb.close();
        walPinScript.current =
          'process.stdout.write(\'pinned:{"size":4096,"mtimeMs":1}\\nreleased\\n\'); setTimeout(() => process.exit(0), 20);';
        const prematureAck = yield* Effect.promise(() =>
          checkDatabaseBackupPrecondition(root, walDbPath, {
            backupSpaceProbe: { readFreeBytes: () => Promise.resolve(2 * 1024 ** 3) },
          }),
        );
        assert.equal(prematureAck?.code, "db-pin-failed");
        assert.include(prematureAck?.diagnostic ?? "", "unexpected-stdout");
      }),
  );

  fakeRuntimeIt("enforces snapshot presence across disk-space-deferred trial rollbacks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rawRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-service-launcher-deferred-rollback-",
      });
      const root = yield* fs.realPath(rawRoot);
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const activeBootMarker = path.join(root, "active-booted");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before-trial");

      const childSource = `
import { writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "migrated-by-trial");
  process.on("message", (msg) => {
    if (msg === "report-invalid-prepared") {
      process.send({ type: "prepared", updateId: "wrong-update-id" });
    }
  });
  process.send("trial-migrated");
  setInterval(() => {}, 1_000);
} else {
  writeFileSync(${JSON.stringify(activeBootMarker)}, "booted");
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

      const updateId = "u-deferred-invalid-prepared";
      const backupDir = path.join(root, "runtime", "db-backup", updateId);
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: updateId,
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );

      let low = false;
      const deferred = Promise.withResolvers<void>();
      const actualStatfs = NodeFSP.statfs;
      const stats = yield* Effect.promise(() => actualStatfs(root));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          const capacity = vi
            .spyOn(NodeFSP, "statfs")
            .mockImplementation(async () => ({ ...stats, bavail: low ? 0 : 1024 ** 4, bsize: 1 }));
          const log = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Waiting for free space")) deferred.resolve();
            return true;
          });
          const listener = (child: NodeChildProcess.ChildProcess) =>
            void child.on("message", (msg) => {
              if (msg === "trial-migrated") {
                low = true;
                child.send("report-invalid-prepared");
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

      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.promise(() => deferred.promise);

      // Recovery intent is already durable in service-state.json before the disk-space retry fires.
      const stateWhileDeferred = yield* Effect.promise(() => readServiceState(statePath));
      assert.deepInclude(stateWhileDeferred.update, {
        id: updateId,
        status: "pending",
        restorePending: true,
      });
      assert.isFalse(yield* fs.exists(activeBootMarker));

      // Remove the snapshot during deferral, restore free space, and confirm retry fails closed.
      yield* fs.remove(backupDir, { recursive: true });
      low = false;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      const failure = yield* Effect.promise(() =>
        running.then(
          () => new Error("launcher unexpectedly completed without snapshot"),
          (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
        ),
      );
      assert.include(
        failure.message,
        `Database recovery snapshot for update ${updateId} is missing.`,
      );
      assert.isFalse(yield* fs.exists(activeBootMarker));
      assert.equal(yield* fs.readFileString(databasePath), "migrated-by-trial");
      const finalState = yield* Effect.promise(() => readServiceState(statePath));
      assert.deepInclude(finalState.update, {
        id: updateId,
        status: "failed",
        reason: "db-restore-failed",
        restorePending: true,
      });
    }),
  );

  fakeRuntimeIt(
    "protects unrestored recovery state from older protocol-4 launchers while keeping older installers blocked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rawRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-mixed-version-recovery-",
        });
        const root = yield* fs.realPath(rawRoot);
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "u-mixed-version");
        const activeBootMarker = path.join(root, "active-booted");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.makeDirectory(backupDir, { recursive: true });
        yield* fs.writeFileString(path.join(backupDir, "database"), "before-trial");
        yield* fs.writeFileString(databasePath, "migrated-by-trial");

        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(activeBootMarker)}, "booted");\nprocess.exit(0);\n`,
          );
        }

        // Exact protocol-4 decoder and installer check from pre-restorePending releases.
        const legacyHasPendingUpdate = (raw: string): boolean => {
          const parsed: unknown = JSON.parse(raw);
          return (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            "update" in parsed &&
            typeof parsed.update === "object" &&
            parsed.update !== null &&
            !Array.isArray(parsed.update) &&
            "status" in parsed.update &&
            parsed.update.status === "pending"
          );
        };
        const legacyDecodeServiceState = (raw: string): Record<string, unknown> | undefined => {
          const parsed: unknown = JSON.parse(raw);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
            return undefined;
          const record = parsed as Record<string, unknown>;
          if (record.protocol !== 3 && record.protocol !== 4) return undefined;
          if (typeof record.activeVersion !== "string") return undefined;
          if (record.update === undefined) return record;
          if (
            typeof record.update !== "object" ||
            record.update === null ||
            Array.isArray(record.update)
          ) {
            return undefined;
          }
          const update = record.update as Record<string, unknown>;
          if (update.status === "pending") {
            return typeof update.dbPath === "string" && update.dbPath.trim() !== ""
              ? record
              : undefined;
          }
          if (
            update.status === "committed" ||
            update.status === "rolled-back" ||
            update.status === "failed"
          ) {
            return record;
          }
          return undefined;
        };

        // Both in-progress restorePending and unrestored failed states block legacy installers and refuse legacy launchers.
        for (const state of [
          {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-mixed-version",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              restorePending: true as const,
              status: "pending" as const,
            },
          },
          {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "u-mixed-version",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              restorePending: true as const,
              status: "failed" as const,
              reason: "db-restore-failed",
            },
          },
        ]) {
          yield* Effect.promise(() => writeServiceState(statePath, state));
          const raw = yield* fs.readFileString(statePath);
          assert.isTrue(legacyHasPendingUpdate(raw));
          assert.isUndefined(legacyDecodeServiceState(raw));
          assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
        }

        // A simulated older launcher subprocess rejects the unrestored state before touching backupDir or booting 1.0.0.
        const legacyLauncherScript = `
import { readFileSync, rmSync, writeFileSync } from "node:fs";
const raw = readFileSync(${JSON.stringify(statePath)}, "utf8");
const parsed = JSON.parse(raw);
const u = parsed.update;
const valid = u === undefined
  ? true
  : u.status === "pending"
    ? typeof u.dbPath === "string" && u.dbPath.trim() !== ""
    : ["committed", "rolled-back", "failed"].includes(u.status);
if (!valid) {
  throw new Error("Service state is invalid or unsupported.");
}
if (u && u.status !== "pending") {
  rmSync(${JSON.stringify(backupDir)}, { recursive: true, force: true });
  writeFileSync(${JSON.stringify(activeBootMarker)}, "legacy-booted");
}
`;
        const legacyRun = yield* Effect.promise(
          () =>
            new Promise<{ readonly code: number | null; readonly stderr: string }>((resolve) => {
              const child = NodeChildProcess.spawn(
                process.execPath,
                ["--input-type=module", "-e", legacyLauncherScript],
                { stdio: ["ignore", "ignore", "pipe"] },
              );
              let stderr = "";
              child.stderr.on("data", (chunk: Buffer) => {
                stderr += chunk.toString("utf8");
              });
              child.once("close", (code) => resolve({ code, stderr }));
            }),
        );
        assert.notEqual(legacyRun.code, 0);
        assert.include(legacyRun.stderr, "Service state is invalid or unsupported.");
        assert.isTrue(yield* fs.exists(path.join(backupDir, "database")));
        assert.isFalse(yield* fs.exists(activeBootMarker));

        // Current launcher decodes the state, restores "before-trial", writes legacy-compatible terminal failed state, and boots 1.0.0.
        const recoveryLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          recoveryLauncher.run().then(
            () => Promise.reject(new Error("recoveryLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(databasePath), "before-trial");
        assert.isTrue(yield* fs.exists(activeBootMarker));
        assert.isFalse(yield* fs.exists(backupDir));
        const settledRaw = yield* fs.readFileString(statePath);
        assert.isFalse(legacyHasPendingUpdate(settledRaw));
        assert.isDefined(legacyDecodeServiceState(settledRaw));
      }),
  );

  fakeRuntimeIt(
    "recovers cleanly when mid-trial WAL undo succeeds and replacement snapshot creation fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rawRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-midtrial-repin-",
        });
        const root = yield* fs.realPath(rawRoot);
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "u-mid-repin");
        const activeBootsPath = path.join(root, "active-boots.jsonl");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.makeDirectory(backupDir, { recursive: true });

        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
        seed.close();
        const stat = yield* Effect.promise(() => NodeFSP.stat(databasePath));
        yield* fs.writeFileString(
          path.join(backupDir, "wal-pin.json"),
          JSON.stringify({ size: stat.size, mtimeMs: stat.mtimeMs }),
        );
        yield* fs.writeFileString(`${databasePath}-wal`, "uncheckpointed-trial-wal");

        const childSource = `
import { appendFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
appendFileSync(${JSON.stringify(activeBootsPath)}, JSON.stringify(context) + "\\n");
process.exit(0);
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
            update: {
              id: "u-mid-repin",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            walHeaderInspectHandler.calls = 0;
            walHeaderInspectHandler.current = () => "process.exit(1);";
          }),
          () =>
            Effect.sync(() => {
              walHeaderInspectHandler.current = undefined;
              walHeaderInspectHandler.calls = 0;
            }),
        );

        // Run 1: mid-trial undo succeeds and retires restorePending before removing backupDir, so replacement header failure rolls back cleanly as a fresh backup failure.
        const firstLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          firstLauncher.run().then(
            () => Promise.reject(new Error("firstLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        assert.isFalse(yield* fs.exists(backupDir));
        const afterFirst = yield* Effect.promise(() => readServiceState(statePath));
        assert.deepEqual(afterFirst, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "u-mid-repin",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "failed",
            reason: "db-backup-failed",
          },
        });

        // Run 2: subsequent restart boots 1.0.0 directly without demanding the retired snapshot.
        walHeaderInspectHandler.current = undefined;
        const secondLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          secondLauncher.run().then(
            () => Promise.reject(new Error("secondLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        const boots = (yield* fs.readFileString(activeBootsPath))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { readonly childVersion: string });
        assert.deepEqual(
          boots.map((entry) => entry.childVersion),
          ["1.0.0", "1.0.0"],
        );
      }),
  );

  fakeRuntimeIt(
    "terminates the live WAL pin subprocess without checkpointing when rollback fails before undoPinnedTrial",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rawRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-service-launcher-walpin-cleanup-",
        });
        const root = yield* fs.realPath(rawRoot);
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const backupRoot = path.join(root, "runtime", "db-backup");
        const activeRowsPath = path.join(root, "active-rows.json");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });

        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
        seed.close();

        const childSource = `
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  const db = new DatabaseSync(${JSON.stringify(databasePath)});
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO t VALUES (2);");
  db.close();
  process.send?.("trial-wrote-wal");
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  const db = new DatabaseSync(${JSON.stringify(databasePath)});
  const rows = db.prepare("SELECT x FROM t ORDER BY x").all();
  db.close();
  writeFileSync(${JSON.stringify(activeRowsPath)}, JSON.stringify(rows));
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

        const pinProcesses: Array<NodeChildProcess.ChildProcess> = [];
        const listener = (child: NodeChildProcess.ChildProcess) => {
          if (
            child.spawnargs.includes("__wal-pin") &&
            !child.spawnargs.includes("--inspect-header") &&
            !child.spawnargs.includes("--clone-file")
          ) {
            pinProcesses.push(child);
          }
          child.on("message", (msg) => {
            if (msg === "trial-wrote-wal") {
              failOpenUnder.dir = backupRoot;
            }
          });
        };
        spawnListeners.add(listener);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            spawnListeners.delete(listener);
            failOpenUnder.dir = undefined;
          }),
        );

        const firstLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const firstFailure = yield* Effect.promise(() =>
          firstLauncher.run().then(
            () => new Error("firstLauncher unexpectedly completed"),
            (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
          ),
        );
        assert.include(firstFailure.message, "EACCES");
        assert.equal(pinProcesses.length, 1);
        const [trialPin] = pinProcesses;
        assert.isDefined(trialPin);
        assert.isTrue(trialPin.exitCode !== null || trialPin.signalCode !== null);
        assert.isTrue(trialPin.stdin?.destroyed ?? true);
        assert.isTrue(trialPin.stdout?.destroyed ?? true);
        assert.isTrue(trialPin.stderr?.destroyed ?? true);
        if (trialPin.pid !== undefined) {
          assert.isFalse(isProcessAlive(trialPin.pid));
        }

        // Clearing EACCES allows recovery to undo the uncheckpointed trial WAL and boot 1.0.0 with row 1 only.
        failOpenUnder.dir = undefined;
        const recoveryLauncher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          recoveryLauncher.run().then(
            () => Promise.reject(new Error("recoveryLauncher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );
        assert.equal(yield* fs.readFileString(activeRowsPath), JSON.stringify([{ x: 1 }]));
      }),
  );
});
