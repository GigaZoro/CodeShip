// @effect-diagnostics nodeBuiltinImport:off -- drives the host's real systemd user manager and cgroups.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isLinuxHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make, scopeMemoryMax } from "./agentScope.ts";

// Every scope lands in this slice, never in an app-t3code slice a running server uses. No dash:
// systemd would nest a dashed name under parent slices that outlive the test.
const SLICE = `t3scopetest${NodeCrypto.randomBytes(4).toString("hex")}.slice`;

// Scopes take OOMPolicy from systemd 253, and the caps need cgroup v2.
const hasRealSystemd =
  isLinuxHost &&
  Boolean(process.env.XDG_RUNTIME_DIR) &&
  NodeFS.existsSync("/sys/fs/cgroup/cgroup.controllers") &&
  NodeChildProcess.spawnSync(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--slice=${SLICE}`,
      "--property=OOMPolicy=kill",
      "--",
      "true",
    ],
    { stdio: "ignore", timeout: 10_000 },
  ).status === 0;

const toTestSlice = (arg: string) =>
  arg.replace(
    /^(--slice=)?app-t3code[\w-]*\.slice$/,
    (_, flag?: string) => `${flag ?? ""}${SLICE}`,
  );

// What a scope's counter files read after the kernel killed one of its processes at the cap.
const KILLED_AT_CAP_EVENTS = "low 0\nhigh 0\nmax 20\noom 1\noom_kill 1\noom_group_kill 0\n";

/** Counter files the code under test reads as recorded instead of live, by full path. */
const replayed = new Map<string, string>();
const ownUnits = new Set<string>();
const ownPids = new Set<number>();
const blocked: Array<string> = [];

const refused = (stderr: string): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr,
  code: ChildProcessSpawner.ExitCode(stderr === "" ? 0 : 1),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

/** Lets through reads, the launch probe, and stops of this test's own units; nothing else. */
const guarded = (real: ProcessRunner.ProcessRunner["Service"]) =>
  ProcessRunner.ProcessRunner.of({
    ...real,
    run: (input) => {
      const { command, args } = input;
      const tool = command.split("/").at(-1);
      const [user, verb] = args;
      if (tool === "systemctl" && user === "--user") {
        if (verb === "show") return real.run({ ...input, args: args.map(toTestSlice) });
        // Production slices keep their limits; the test's scopes carry their own.
        if (verb === "set-property") return Effect.succeed(refused(""));
        if (
          (verb === "stop" || verb === "reset-failed" || verb === "kill") &&
          ownUnits.has(args.at(-1) ?? "")
        ) {
          return real.run(input);
        }
      }
      if (tool === "systemd-run" && args.at(-1) === "true" && args.at(-2) === "--") {
        return real.run({ ...input, args: args.map(toTestSlice) });
      }
      blocked.push(`${tool} ${args.join(" ")}`);
      return Effect.succeed(refused("blocked by the agent scope integration test"));
    },
  });

const withRealScope = <A, E>(body: (scope: Effect.Success<typeof make>) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const real = yield* ProcessRunner.make();
    const fileSystem = yield* FileSystem.FileSystem;
    const scope = yield* make.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (path, encoding) => {
          const text = replayed.get(path);
          return text === undefined
            ? fileSystem.readFileString(path, encoding)
            : Effect.succeed(text);
        },
      }),
      // Never stop a slice, even the test's own, from the code under test.
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: true }),
      Effect.provideService(ProcessRunner.ProcessRunner, guarded(real)),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, process.env),
    );
    return yield* body(scope);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-systemd-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

interface Running {
  readonly pid: number;
  readonly exited: Promise<NodeJS.Signals | number | null>;
}

/** Starts a wrapped launch in the test slice; resolves once the workload runs inside its scope. */
const start = (wrapped: { readonly command: string; readonly args: ReadonlyArray<string> }) => {
  const args = wrapped.args.map(toTestSlice);
  expect(args.filter((arg) => arg.includes("app-t3code"))).toEqual([]);
  return Effect.promise(
    () =>
      new Promise<Running>((resolve, reject) => {
        const child = NodeChildProcess.spawn(wrapped.command, args, {
          stdio: ["ignore", "pipe", "inherit"],
        });
        if (child.pid === undefined) {
          reject(new Error("the wrapped launch did not start"));
          return;
        }
        const pid = child.pid;
        ownPids.add(pid);
        const exited = new Promise<NodeJS.Signals | number | null>((done) =>
          child.on("exit", (code, signal) => done(signal ?? code)),
        );
        child.stdout.once("data", () => resolve({ pid, exited }));
        void exited.then((status) => reject(new Error(`the workload exited early: ${status}`)));
      }),
  );
};

const READY_THEN_SLEEP = ["-c", "echo ready; exec sleep 60"];

const show = (unit: string, properties: ReadonlyArray<string>) =>
  new Map(
    NodeChildProcess.execFileSync(
      "systemctl",
      ["--user", "show", unit, `--property=${properties.join(",")}`],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

const counter = (controlGroup: string, file: string, key: string) => {
  const text = NodeFS.readFileSync(`/sys/fs/cgroup${controlGroup}/${file}`, "utf8");
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
};

const unitOf = (args: ReadonlyArray<string>) =>
  args.find((arg) => arg.startsWith("--unit="))?.slice("--unit=".length) ?? "";

const stopProcess = (running: Running) =>
  Effect.promise(() => {
    process.kill(running.pid, "SIGTERM");
    return running.exited;
  });

describe.skipIf(!hasRealSystemd)("AgentScope on a real systemd user manager", () => {
  afterEach(() => {
    for (const pid of ownPids) {
      // Only a PID this test spawned that still runs in its slice: PIDs get reused.
      let cgroup = "";
      try {
        cgroup = NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8");
      } catch {
        // Already gone.
      }
      if (cgroup.includes(`/${SLICE}/`)) process.kill(pid, "SIGKILL");
    }
    ownPids.clear();
    for (const unit of ownUnits) {
      NodeChildProcess.spawnSync("systemctl", ["--user", "stop", unit], { timeout: 15_000 });
      NodeChildProcess.spawnSync("systemctl", ["--user", "reset-failed", unit], { timeout: 5_000 });
    }
    ownUnits.clear();
    replayed.clear();
    expect(blocked.splice(0)).toEqual([]);
  });

  afterAll(() => {
    NodeChildProcess.spawnSync("systemctl", ["--user", "stop", SLICE], { timeout: 15_000 });
  });

  it.live("caps an agent scope, reads its slice's counters, and reports no kill on exit", () =>
    withRealScope((scope) =>
      Effect.gen(function* () {
        const cap = scopeMemoryMax("agent", NodeOS.totalmem());
        const wrapped = yield* scope.wrap({
          command: "sh",
          args: READY_THEN_SLEEP,
          name: "claude",
          threadId: "agent",
        });
        const unit = unitOf(wrapped.args);
        ownUnits.add(unit);
        const running = yield* start(wrapped);

        const properties = show(unit, [
          "Slice",
          "OOMPolicy",
          "MemoryMax",
          "MemorySwapMax",
          "ControlGroup",
          "ActiveState",
        ]);
        expect(properties.get("Slice")).toBe(SLICE);
        expect(properties.get("OOMPolicy")).toBe("kill");
        expect(properties.get("MemoryMax")).toBe(String(cap));
        expect(properties.get("MemorySwapMax")).toBe("0");
        expect(properties.get("ActiveState")).toBe("active");
        // The kernel files the cap attribution reads, at the scope and at its slice.
        const controlGroup = properties.get("ControlGroup") ?? "";
        const sliceGroup = show(SLICE, ["ControlGroup"]).get("ControlGroup") ?? "";
        expect(controlGroup.startsWith(`${sliceGroup}/`)).toBe(true);
        for (const group of [controlGroup, sliceGroup]) {
          for (const file of ["memory.events", "memory.events.local"]) {
            expect(counter(group, file, "oom")).toBe(0);
            expect(counter(group, file, "oom_kill")).toBe(0);
          }
        }

        // A turn end while the agent runs takes a baseline and claims nothing.
        expect(yield* scope.memoryKill("agent")).toBeUndefined();
        yield* stopProcess(running);

        // An agent that exits without an OOM is never reported as a memory kill.
        expect(yield* scope.memoryKill("agent")).toBeUndefined();
        expect(show(unit, ["ActiveState"]).get("ActiveState")).not.toBe("active");
      }),
    ),
  );

  it.live("keeps a shared scope's process running and claims its cap kill once", () =>
    withRealScope((scope) =>
      Effect.gen(function* () {
        const wrapped = yield* scope.wrap({
          command: "sh",
          args: READY_THEN_SLEEP,
          name: "codex",
          threadId: "shared",
          shared: true,
        });
        const unit = unitOf(wrapped.args);
        ownUnits.add(unit);
        const running = yield* start(wrapped);

        const properties = show(unit, ["OOMPolicy", "MemoryMax", "ControlGroup"]);
        expect(properties.get("OOMPolicy")).toBe("continue");
        expect(properties.get("MemoryMax")).toBe(
          String(scopeMemoryMax("agent", NodeOS.totalmem())),
        );
        const controlGroup = properties.get("ControlGroup") ?? "";
        expect(counter(controlGroup, "memory.events.local", "oom")).toBe(0);
        expect(counter(controlGroup, "memory.events", "oom_kill")).toBe(0);

        expect(yield* scope.memoryKill("shared")).toBeUndefined();
        expect(yield* scope.memoryKill("shared")).toBeUndefined();
        expect(NodeFS.existsSync(`/proc/${running.pid}`)).toBe(true);

        // A process of the live scope dies at its cap; no workload here leaks, so its counters are replayed.
        for (const file of ["memory.events", "memory.events.local"]) {
          replayed.set(`/sys/fs/cgroup${controlGroup}/${file}`, KILLED_AT_CAP_EVENTS);
        }
        expect(yield* scope.memoryKill("shared")).toMatchObject({
          scope: "codex",
          capBytes: scopeMemoryMax("agent", NodeOS.totalmem()),
        });
        // A later turn that fails with the counters unchanged is not relabelled.
        expect(yield* scope.memoryKill("shared")).toBeUndefined();
        expect(NodeFS.existsSync(`/proc/${running.pid}`)).toBe(true);
        replayed.clear();

        yield* stopProcess(running);
        expect(yield* scope.memoryKill("shared")).toBeUndefined();
      }),
    ),
  );

  it.live("stops a command scope and reports no memory kill for it", () =>
    withRealScope((scope) =>
      Effect.gen(function* () {
        const wrapped = yield* scope.wrap({
          command: "sh",
          args: READY_THEN_SLEEP,
          name: "command",
          memoryCap: "command",
          survivesRestart: true,
        });
        const unit = unitOf(wrapped.args);
        ownUnits.add(unit);
        const running = yield* start(wrapped);

        const properties = show(unit, ["OOMPolicy", "MemoryMax", "MemorySwapMax"]);
        expect(properties.get("OOMPolicy")).toBe("continue");
        expect(properties.get("MemoryMax")).toBe(
          String(scopeMemoryMax("command", NodeOS.totalmem())),
        );
        expect(properties.get("MemorySwapMax")).toBe("0");
        expect(yield* scope.commandMemoryKill(unit)).toBeUndefined();
        expect(yield* scope.cpuSeconds(unit)).toBeGreaterThanOrEqual(0);

        yield* scope.stopCommand(unit);
        const status = yield* Effect.promise(() => running.exited);

        expect(status).toBe("SIGTERM");
        expect(yield* scope.stopCommand(unit)).toBe(true);
      }),
    ),
  );
});
