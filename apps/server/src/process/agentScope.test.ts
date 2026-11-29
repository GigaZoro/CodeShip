// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope, agentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { pathEntryTempRoot } from "../serverTemp.testkit.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { classifyScope, make, ownedAgentSlice, type ScopeState } from "./agentScope.ts";

const GiB = 1024 ** 3;
const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3, swapKb: 2 * 1024 ** 2 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => memory.total,
}));
const makeBinDirectory = () =>
  NodeFS.mkdtempSync(NodePath.join(pathEntryTempRoot(), "agent-scope-"));

const running: ScopeState = {
  loadState: "loaded",
  activeState: "active",
  result: "success",
  oomKills: 0,
  populated: true,
  controlGroup: "/user.slice/t3code-agent.scope",
};

describe("classifyScope", () => {
  it("reports an OOM kill only once systemd records it", () => {
    expect(classifyScope({ ...running, activeState: "failed", result: "oom-kill" })).toBe(
      "oom-killed",
    );
    expect(classifyScope({ ...running, oomKills: 1 })).toBe("stopping");
    expect(classifyScope({ ...running, populated: false })).toBe("stopping");
    expect(classifyScope({ ...running, activeState: "deactivating" })).toBe("stopping");
  });
});

interface FakeUnit {
  activeState: string;
  result: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly agentPath: string;
    /** systemd-run fails as it does when XDG_RUNTIME_DIR is full. */
    readonly breakScopes: () => void;
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    stopFails = false,
    showFails = false,
    runtimeDir = "/run/user/1",
    memoryPolicy,
    leftovers = false,
    liveOwner = false,
    noBinSh = false,
    noScopes = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly showFails?: boolean;
    readonly runtimeDir?: string;
    readonly memoryPolicy?: string;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = makeBinDirectory();
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    let scopesBroken = false;
    const failingVerbs = new Set<string>();
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (scopesBroken && NodePath.basename(command) === "systemd-run") {
            return {
              ...output(""),
              stderr:
                "Failed to start transient scope unit: Unit run-p402236-i4601228.scope not found.",
              code: ChildProcessSpawner.ExitCode(1),
            };
          }
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (showFails && verb === "show") return output("", 1);
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `ControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const toFakeCgroup = (path: string) =>
      path.replaceAll("\\", "/").replace("/sys/fs/cgroup", cgroupRoot);
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HostProcess.Environment,
        noScopes
          ? { PATH: bin }
          : {
              PATH: bin,
              XDG_RUNTIME_DIR: runtimeDir,
              ...(memoryPolicy === undefined
                ? {}
                : { T3CODE_AGENT_SLICE_MEMORY_POLICY: memoryPolicy }),
            },
      ),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) =>
          noBinSh && path === "/bin/sh" ? Effect.succeed(false) : fileSystem.exists(path),
        readFileString: (path, encoding) =>
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(toFakeCgroup(path), encoding),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(toFakeCgroup(path), data, options),
      }),
    );
    const breakScopes = () => {
      scopesBroken = true;
    };
    // The simulated Linux host resolves PATH with POSIX separators, even on a Windows test host.
    const agentPath = NodePath.posix.join(bin, "agent");
    return yield* body({
      scope,
      units,
      calls,
      failingVerbs,
      stateDir,
      cgroupRoot,
      agentPath,
      breakScopes,
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  { populated, oomKills }: { readonly populated: boolean; readonly oomKills: number | undefined },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map((command) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect.each([undefined, "automatic", "host-managed", "invalid"])(
    "preserves scopes and OOM handling with memory policy %s",
    (memoryPolicy) =>
      withFakeSystemd(
        ({ scope, units, calls, stateDir }) =>
          Effect.gen(function* () {
            const first = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "agent",
              threadId: "a",
            });
            expect(first.args).toContain(`--slice=${ownedAgentSlice(stateDir)}`);
            expect(first.args).toContain("--property=OOMPolicy=stop");
            yield* scope.wrap({ command: "agent", args: [], name: "agent", threadId: "b" });
            const limits = calls.filter(
              (args) => args.includes("set-property") && args.includes("app-t3code-agents.slice"),
            );
            expect(limits).toHaveLength(memoryPolicy === "host-managed" ? 0 : 1);
            if (memoryPolicy !== "host-managed") {
              expect(limits[0]).toContain("app-t3code-agents.slice");
              expect(limits[0]?.some((arg) => arg.startsWith("MemoryHigh="))).toBe(true);
              expect(limits[0]?.some((arg) => arg.startsWith("MemoryMax="))).toBe(true);
            }
            units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
            expect(yield* scope.oomKilled("a")).toBe(true);
            yield* scope.clear("a");
            expect(yield* scope.oomKilled("a")).toBe(false);
          }),
        memoryPolicy === undefined ? {} : { memoryPolicy },
      ),
  );

  it.effect("launches through sh from PATH when the host has no /bin/sh", () =>
    Effect.gen(function* () {
      const withScopes = yield* withFakeSystemd(({ scope }) =>
        scope.wrap({ command: "agent", args: [], name: "t" }),
      );
      expect(withScopes.command).toBe("/bin/sh");
      const scoped = yield* withFakeSystemd(
        ({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }),
        { noBinSh: true },
      );
      const unscoped = yield* withFakeSystemd(
        ({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }),
        { noBinSh: true, noScopes: true },
      );
      for (const launch of [scoped, unscoped]) {
        expect(NodePath.basename(launch.command)).toBe("sh");
        expect(launch.command).not.toBe("/bin/sh");
        expect(NodePath.basename(String(launch.args.at(-1)))).toBe("agent");
      }
      expect(unscoped.args).not.toContain("--scope");
    }),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "keeps a symlinked parent in absolute and relative executable paths",
    () =>
      withFakeSystemd(({ scope }) =>
        Effect.gen(function* () {
          const plain = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "s" });
          const bin = NodePath.dirname(String(plain.args.at(-1)));
          NodeFS.mkdirSync(NodePath.join(bin, "real", "sub"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(bin, "real", "agent"), "", { mode: 0o755 });
          NodeFS.symlinkSync(NodePath.join(bin, "real", "sub"), NodePath.join(bin, "link"));
          // The kernel follows the link before "..", so this names real/agent, not bin/agent.
          const command = `${NodePath.join(bin, "link")}/../agent`;
          const wrapped = yield* scope.wrap({ command, args: [], name: "t", threadId: "s" });
          expect(wrapped.args.at(-1)).toBe(command);
          // A relative path is anchored to the cwd the same way, without collapsing "..".
          const relative = `${NodePath.relative(process.cwd(), NodePath.join(bin, "link"))}/../agent`;
          const anchored = yield* scope.wrap({
            command: relative,
            args: [],
            name: "t",
            threadId: "s",
          });
          expect(anchored.args.at(-1)).toBe(`${process.cwd()}${NodePath.sep}${relative}`);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("keeps a running scope while hundreds of other threads launch", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const live = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "live" });
        units.set(unitOf(live), { activeState: "active", result: "success" });
        for (let index = 0; index < 600; index++) {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: `other-${index}` });
        }
        units.set(unitOf(live), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("live")).toBe(true);
      }),
    ),
  );

  it.effect("delegates every agent scope so rootless containers can manage their cgroups", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const codex = yield* launchCodex(scope, "a");
        const terminal = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "terminal",
          survivesRestart: true,
        });
        for (const launch of [agent, codex, terminal]) {
          expect(launch.args).toContain("--property=Delegate=yes");
        }
      }),
    ),
  );

  it.effect("caps agent memory and yields CPU, disk, and tasks to the server", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const setProperties = calls.filter(([, verb]) => verb === "set-property");
        expect(setProperties).toEqual([
          [
            "--user",
            "set-property",
            "--runtime",
            "app-t3code-agents.slice",
            expect.stringMatching(/^MemoryHigh=\d+$/),
            expect.stringMatching(/^MemoryMax=\d+$/),
          ],
          [
            "--user",
            "set-property",
            "--runtime",
            "app-t3code.slice",
            "CPUWeight=10",
            "IOWeight=10",
            "TasksMax=25%",
          ],
        ]);
      }),
    ),
  );

  it.effect("follows a live memory or swap change at the next launch", () => {
    memory.total = 16 * GiB;
    memory.swapKb = 2 * 1024 ** 2;
    return withFakeSystemd(({ scope, calls, failingVerbs }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
        memory.swapKb = 2 * 1024 ** 2;
      }),
    );
  });

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect.each([
    "populated",
    "unreadable",
    "stop failed",
    "manager unavailable",
    "failed populated",
    "inactive populated",
    "failed with unreadable events",
    "inactive with unreadable events",
  ] as const)("keeps command cleanup pending when its scope is %s", (failure) =>
    withFakeSystemd(
      ({ scope, units, cgroupRoot, calls }) =>
        Effect.gen(function* () {
          const unit = "t3code-command-owned.scope";
          exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: undefined });
          if (failure === "failed populated") units.get(unit)!.activeState = "failed";
          if (failure === "inactive populated") units.get(unit)!.activeState = "inactive";
          if (failure.endsWith("with unreadable events")) {
            units.get(unit)!.activeState = failure.split(" ")[0]!;
            NodeFS.unlinkSync(NodePath.join(cgroupRoot, unit, "cgroup.events"));
          }
          expect(yield* scope.stopCommand(unit)).toBe(false);
          expect(calls.filter(([, verb]) => verb === "reset-failed")).toEqual([]);
          if (failure === "failed populated" || failure === "inactive populated") {
            NodeFS.writeFileSync(NodePath.join(cgroupRoot, unit, "cgroup.events"), "populated 0\n");
            expect(yield* scope.stopCommand(unit)).toBe(true);
          }
          if (failure === "populated") {
            expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
            exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: undefined });
            expect(yield* scope.stopCommand(unit)).toBe(true);
            units.get(unit)!.activeState = "inactive";
            expect(yield* scope.stopCommand(unit)).toBe(true);
            units.delete(unit);
            expect(yield* scope.stopCommand(unit)).toBe(true);
          }
        }),
      {
        showFails: failure === "unreadable",
        stopFails: failure === "stop failed",
        runtimeDir: failure === "manager unavailable" ? "" : "/run/user/1",
      },
    ),
  );

  it.effect.each(["without a control group", "with an empty control group"] as const)(
    "counts a failed command scope %s as stopped and resets it",
    (shape) =>
      withFakeSystemd(({ scope, units, cgroupRoot, calls }) =>
        Effect.gen(function* () {
          const unit = "t3code-command-owned.scope";
          if (shape === "without a control group") {
            units.set(unit, { activeState: "failed", result: "timeout" });
          } else {
            exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: undefined });
            units.get(unit)!.activeState = "failed";
          }
          expect(yield* scope.stopCommand(unit)).toBe(true);
          expect(stopsOf(calls)).toEqual([]);
          expect(calls.filter(([, verb]) => verb === "reset-failed")).toEqual([
            ["--user", "reset-failed", unit],
          ]);
          expect(units.has(unit)).toBe(false);
        }),
      ),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect.each([true, false])(
    "cleans up an OOM exit without losing its diagnosis (OOMPolicy=%s)",
    (oomPolicy) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const unit = unitOf(agent);
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: undefined });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toEqual(
              oomPolicy ? [] : [["--user", "stop", "--no-block", unit]],
            );

            // The kernel records the kill before systemd records the OOM result.
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1 });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toHaveLength(oomPolicy ? 0 : 2);

            if (oomPolicy) {
              units.set(unit, { activeState: "failed", result: "oom-kill" });
              expect(yield* scope.oomKilled("a")).toBe(true);
              units.delete(unit);
              expect(yield* scope.oomKilled("a")).toBe(true);
            }
          }),
        { oomPolicy },
      ),
  );

  it.effect("reports failed daemon cleanup without failing session teardown", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
    });
    return withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
          yield* scope.stop(unitOf(agent));
          expect(warnings.flat()).toContain("Could not stop an exited agent's scope");
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
      { stopFails: true },
    );
  });

  it.effect("launches agents unscoped once systemd can no longer create a scope", () =>
    withFakeSystemd(({ scope, agentPath, breakScopes }) =>
      Effect.gen(function* () {
        const scoped = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(scoped.args).toContain("--scope");

        breakScopes();
        const launch = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "b" });
        expect(launch).toEqual(agentScopeCommand({ command: agentPath, args: [] }));
      }),
    ),
  );

  it.effect("launches macOS agents through the launcher that runs them below the server", () =>
    Effect.gen(function* () {
      const bin = makeBinDirectory();
      const agentPath = NodePath.posix.join(bin, "agent");
      NodeFS.writeFileSync(agentPath, "", { mode: 0o755 });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true })),
      );
      const scope = yield* make.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({ run: () => Effect.die("macOS needs no systemd") }),
        ),
      );
      const launch = yield* scope.wrap({ command: "agent", args: ["a b"], name: "t" });
      expect(launch).toEqual(agentScopeCommand({ command: agentPath, args: ["a b"] }));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("leaves a quiet slice alone", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(calls.filter(([, verb]) => verb === "stop")).toEqual([]);
      }),
    ),
  );
});
