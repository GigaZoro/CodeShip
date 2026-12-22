// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope, agentScopeCommand, memoryKillFailure } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { pathEntryTempRoot } from "../serverTemp.testkit.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { commandShellScript } from "./agentCommandShell.ts";
import {
  classifyScope,
  make,
  ownedAgentSlice,
  scopeMemoryMax,
  type ScopeState,
} from "./agentScope.ts";

const GiB = 1024 ** 3;
const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3 }));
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
  memoryPeak?: number;
  /** Runs as systemd is asked about the unit, before it answers. */
  beforeShow?: () => Effect.Effect<void>;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly bin: string;
    readonly agentPath: string;
    /** Each unit a stop was asked for, so a test can await one made in the background. */
    readonly stopped: Queue.Queue<string>;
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
    noBusctl = false,
    literalArgs = true,
    busyManager = false,
    shells = ["bash", "zsh"],
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly showFails?: boolean;
    readonly runtimeDir?: string;
    readonly memoryPolicy?: string;
    /** "empty": a killed server's slice whose agents have all exited since. */
    readonly leftovers?: boolean | "empty";
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly noBusctl?: boolean;
    /** systemd-run takes --expand-environment, which systemd 254 added. */
    readonly literalArgs?: boolean;
    /** The manager turns away the second scope it is asked for, as a busy one can. */
    readonly busyManager?: boolean;
    readonly shells?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = makeBinDirectory();
    const tools = ["systemd-run", "systemctl", "agent", "sh", ...(noBusctl ? [] : ["busctl"])];
    for (const name of [...tools, ...shells]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const stopped = yield* Queue.unbounded<string>();
    let scopesBroken = false;
    let scopesStarted = 0;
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
        Effect.suspend(
          () =>
            (args[1] === "show" ? units.get(args[2] ?? "")?.beforeShow?.() : undefined) ??
            Effect.void,
        ).pipe(
          Effect.andThen(
            Effect.sync((): ProcessRunner.ProcessRunOutput => {
              calls.push(args);
              if (
                busyManager &&
                NodePath.basename(command) === "systemd-run" &&
                args.includes("--scope") &&
                ++scopesStarted === 2
              ) {
                return output("", 1);
              }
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
              if (!literalArgs && args.includes("--expand-environment=no")) return output("", 1);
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
                      `ControlGroup=${state.controlGroup ?? ""}\n` +
                      `MemoryPeak=${state.memoryPeak ?? "[not set]"}\n`,
              );
            }),
          ),
          Effect.tap(() => (args[1] === "stop" ? Queue.offer(stopped, args.at(-1)!) : Effect.void)),
        ),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers === "empty") {
      const controlGroup = `/${ownedAgentSlice(stateDir)}`;
      NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
        "populated 0\n",
      );
      units.set(ownedAgentSlice(stateDir), {
        activeState: "active",
        result: "success",
        controlGroup,
      });
    } else if (leftovers) {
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
        exists: (path) => (path === "/bin/sh" ? Effect.succeed(!noBinSh) : fileSystem.exists(path)),
        // Synchronous, so a fiber the test clock wakes reaches its next sleep before the clock returns.
        readFileString: (path, encoding) =>
          path.replaceAll("\\", "/").startsWith("/sys/fs/cgroup")
            ? Effect.try({
                try: () => NodeFS.readFileSync(toFakeCgroup(path), "utf8"),
                catch: (cause) =>
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: path,
                    cause,
                  }),
              })
            : fileSystem.readFileString(path, encoding),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(toFakeCgroup(path), data, options),
      }),
    );
    const breakScopes = () => {
      scopesBroken = true;
    };
    const agentPath = NodePath.join(bin, "agent");
    return yield* body({
      scope,
      units,
      calls,
      failingVerbs,
      stateDir,
      cgroupRoot,
      bin,
      agentPath,
      stopped,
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
  {
    populated,
    oomKills,
    capOoms = 0,
    groupKills = 0,
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly capOoms?: number;
    /** Scopes in this cgroup's tree that a kernel OOM killed as one unit; before Linux 5.17, uncounted. */
    readonly groupKills?: number | "uncounted";
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable. The hierarchical `oom` also
  // counts a nested container's own limit, so only the local one names this scope's cap.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 7\noom ${oomKills}\noom_kill ${oomKills}\n` +
        (groupKills === "uncounted" ? "" : `oom_group_kill ${groupKills}\n`),
    );
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events.local"),
      `low 0\nhigh 0\nmax 7\noom ${capOoms}\noom_kill ${Math.min(capOoms, oomKills)}\n`,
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
            expect(first.args).toContain("--property=OOMPolicy=kill");
            yield* scope.wrap({ command: "agent", args: [], name: "agent", threadId: "b" });
            const limits = calls.filter(
              (args) => args.includes("set-property") && args.includes("app-t3code-agents.slice"),
            );
            expect(limits).toHaveLength(memoryPolicy === "host-managed" ? 0 : 1);
            if (memoryPolicy !== "host-managed") {
              expect(limits[0]).toContain("app-t3code-agents.slice");
              expect(limits[0]).toContain("MemoryHigh=infinity");
              expect(limits[0]?.some((arg) => arg.startsWith("MemoryMax="))).toBe(true);
            }
            units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
            expect(yield* scope.memoryKill("a")).toBeDefined();
            yield* scope.clear("a");
            expect(yield* scope.memoryKill("a")).toBeUndefined();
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
        expect(yield* scope.memoryKill("a")).toBeUndefined();

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.memoryKill("a")).toBeDefined();
        units.delete(unitOf(second));
        expect(yield* scope.memoryKill("a")).toBeDefined();

        yield* scope.clear("a");
        expect(yield* scope.memoryKill("a")).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running and attributes no OOM below their cap to the launch thread",
    () =>
      withFakeSystemd(({ scope, units }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=kill");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.memoryKill("a")).toBeDefined();

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=kill");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          // Tracked for its cap, so systemd keeps the unit and its peak after a kill empties it.
          expect(codex.args).not.toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.memoryKill("a")).toBeUndefined();
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.memoryKill("a")).toBeUndefined();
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
        expect(yield* scope.memoryKill("live")).toBeDefined();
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
            "MemoryHigh=infinity",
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

  it.effect("follows a live memory change at the next launch", () => {
    memory.total = 16 * GiB;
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
        expect(memoryLimits()).toEqual([["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = ["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);
        memory.total = 16 * GiB;
      }),
    );
  });

  it.effect.each([undefined, "host-managed"])(
    "caps each agent and command scope on its own, terminals not (memory policy %s)",
    (memoryPolicy) => {
      memory.total = 96 * GiB;
      return withFakeSystemd(
        ({ scope }) =>
          Effect.gen(function* () {
            const claude = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
            });
            const command = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "command",
              memoryCap: "command",
              survivesRestart: true,
            });
            const inner = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "command",
              memoryCap: "command",
              innerLoop: true,
              survivesRestart: true,
            });
            expect(inner.args).toContain("--property=CPUWeight=20");
            expect(
              inner.args.includes(`--property=MemoryHigh=${Math.floor(96 * GiB * 0.4) - GiB}`),
            ).toBe(memoryPolicy !== "host-managed");
            expect(command.args).not.toContain("--property=CPUWeight=20");
            const terminal = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "terminal",
              memoryCap: "none",
              survivesRestart: true,
            });
            const capsOf = (launch: { readonly args: ReadonlyArray<string> }) =>
              launch.args.filter((arg) => /^--property=Memory(Max|SwapMax|High)=/.test(arg));
            // A runaway agent dies as one unit; a command loses only its biggest process,
            // so its runner still records the exit.
            expect(claude.args).toContain("--property=OOMPolicy=kill");
            expect(command.args).toContain("--property=OOMPolicy=continue");
            expect(capsOf(terminal)).toEqual([]);
            if (memoryPolicy === "host-managed") {
              expect(capsOf(claude)).toEqual([]);
              expect(capsOf(command)).toEqual([]);
            } else {
              expect(capsOf(claude)).toEqual([
                `--property=MemoryMax=${24 * GiB}`,
                "--property=MemorySwapMax=0",
              ]);
              expect(capsOf(command)).toEqual([
                `--property=MemoryMax=${Math.floor(96 * GiB * 0.4)}`,
                "--property=MemorySwapMax=0",
              ]);
            }
            memory.total = 16 * GiB;
          }),
        memoryPolicy === undefined ? {} : { memoryPolicy },
      );
    },
  );

  it("sizes scope caps from RAM and never above the agents slice", () => {
    expect(scopeMemoryMax("agent", 16 * GiB)).toBe(12 * GiB);
    expect(scopeMemoryMax("agent", 32 * GiB)).toBe(16 * GiB);
    expect(scopeMemoryMax("agent", 96 * GiB)).toBe(24 * GiB);
    expect(scopeMemoryMax("command", 16 * GiB)).toBe(12 * GiB);
    expect(scopeMemoryMax("command", 8 * GiB)).toBe(6 * GiB);
  });

  it.effect("names the cap only when the scope died at its own cap", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const cap = scopeMemoryMax("agent", memory.total);
        const launch = (threadId: string) =>
          scope.wrap({ command: "agent", args: [], name: "claude", threadId });

        // The kernel counted an OOM at the scope's own limit; its cgroup is not yet released.
        const atLimit = unitOf(yield* launch("limit"));
        exitedAgent(units, cgroupRoot, atLimit, { populated: false, oomKills: 1, capOoms: 1 });
        units.set(atLimit, {
          activeState: "failed",
          result: "oom-kill",
          controlGroup: `/${atLimit}`,
        });
        const killed = yield* scope.memoryKill("limit");
        expect(killed).toEqual({ scope: "claude", capBytes: cap, peakBytes: undefined });
        expect(memoryKillFailure(killed!)).toEqual({
          message: "Killed: the claude scope exceeded its 12.0 GiB memory cap.",
          code: "memory_cap_exceeded",
          retryable: false,
        });

        // systemd 256+ keeps MemoryPeak after the cgroup is gone.
        const peaked = unitOf(yield* launch("peak"));
        units.set(peaked, { activeState: "failed", result: "oom-kill", memoryPeak: cap - 4096 });
        expect((yield* scope.memoryKill("peak"))?.capBytes).toBe(cap);

        // Host or slice pressure picked this scope well below its cap.
        const pressured = unitOf(yield* launch("host"));
        units.set(pressured, { activeState: "failed", result: "oom-kill", memoryPeak: 2 * GiB });
        const victim = yield* scope.memoryKill("host");
        expect(victim).toEqual({ scope: "claude", capBytes: undefined, peakBytes: 2 * GiB });
        expect(memoryKillFailure(victim!)).toEqual({
          message: "Killed: out of memory (peak 2.0 GiB).",
          code: "oom_kill",
        });

        // A file read filled the cap with cache, then host pressure killed it: the counter wins.
        const cached = unitOf(yield* launch("cache"));
        exitedAgent(units, cgroupRoot, cached, { populated: false, oomKills: 1, capOoms: 0 });
        units.set(cached, {
          activeState: "failed",
          result: "oom-kill",
          controlGroup: `/${cached}`,
          memoryPeak: cap,
        });
        expect((yield* scope.memoryKill("cache"))?.capBytes).toBeUndefined();
      }),
    ),
  );

  it.effect("reports each kill at a shared scope's cap once, to the failing turn", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(yield* launchCodex(scope, "b"));
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1, capOoms: 0 });
        expect(yield* scope.memoryKill("b")).toBeUndefined();

        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 2, capOoms: 1 });
        expect(yield* scope.memoryKill("b")).toMatchObject({
          scope: "codex",
          capBytes: scopeMemoryMax("agent", memory.total),
        });
        // The app server lives on; a later unrelated failure is not this kill's.
        expect(yield* scope.memoryKill("b")).toBeUndefined();

        // The scope empties later with the same peak: the kill was already reported.
        units.set(unit, {
          activeState: "inactive",
          result: "success",
          memoryPeak: scopeMemoryMax("agent", memory.total),
        });
        expect(yield* scope.memoryKill("b")).toBeUndefined();
      }),
    ),
  );

  it.effect("does not name a cap kill from a shared scope's OOM that killed nothing", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(yield* launchCodex(scope, "b"));
        // A dying process freed enough memory: the OOM at the cap counted, but nothing was killed.
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0, capOoms: 1 });
        expect(yield* scope.memoryKill("b")).toBeUndefined();
        // A later kill by the system-wide OOM killer adds no OOM at this scope's cap.
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1, capOoms: 1 });

        const killed = yield* scope.memoryKill("b");

        expect(killed).toBeUndefined();
      }),
    ),
  );

  it.effect("names a shared scope's cap kill of a process in a nested cgroup", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(yield* launchCodex(scope, "b"));
        // A container a tool started under the scope counts its killed process in its own cgroup.
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1, capOoms: 1 });
        NodeFS.writeFileSync(
          NodePath.join(cgroupRoot, unit, "memory.events.local"),
          "low 0\nhigh 0\nmax 7\noom 1\noom_kill 0\n",
        );

        const killed = yield* scope.memoryKill("b");

        expect(killed?.capBytes).toBe(scopeMemoryMax("agent", memory.total));
      }),
    ),
  );

  it.effect("does not name a cap kill from an emptied shared scope's peak alone", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        // OOMPolicy=continue leaves Result alone, and page cache from a large read fills a
        // scope to its cap too, so an emptied scope with a peak at its cap proves nothing.
        const unit = unitOf(yield* launchCodex(scope, "c"));
        units.set(unit, {
          activeState: "inactive",
          result: "success",
          memoryPeak: scopeMemoryMax("agent", memory.total),
        });

        const killed = yield* scope.memoryKill("c");

        expect(killed).toBeUndefined();
      }),
    ),
  );

  it.effect("names a later turn's cap kill after an earlier turn ended healthy", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const cap = scopeMemoryMax("agent", memory.total);
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "claude", threadId: "a" }),
        );
        // The first turn ends with a live session whose counter reads zero.
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0, capOoms: 0 });
        expect(yield* scope.memoryKill("a")).toBeUndefined();
        // The second turn leaks to the cap, and OOMPolicy=kill removes the cgroup before the read.
        units.set(unit, { activeState: "failed", result: "oom-kill", memoryPeak: cap - 4096 });

        const killed = yield* scope.memoryKill("a");

        expect(killed?.capBytes).toBe(cap);
      }),
    ),
  );

  it.effect("reads the peak from a live agent cgroup where systemd does not report it", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "claude", threadId: "a" }),
        );
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 1, capOoms: 1 });
        NodeFS.writeFileSync(NodePath.join(cgroupRoot, unit, "memory.peak"), `${3 * GiB}\n`);
        units.set(unit, { activeState: "failed", result: "oom-kill", controlGroup: `/${unit}` });

        const killed = yield* scope.memoryKill("a");

        expect(killed?.peakBytes).toBe(3 * GiB);
      }),
    ),
  );

  it.effect("sets no cap where a scope cannot die as one unit", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          const launch = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId: "a",
          });
          expect(launch.args.filter((arg) => arg.startsWith("--property=MemoryMax="))).toEqual([]);
        }),
      { oomPolicy: false },
    ),
  );

  it.effect("reports a command's process killed at its cap while its scope remains", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({
            command: "agent",
            args: [],
            name: "command",
            memoryCap: "command",
            survivesRestart: true,
          }),
        );
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        expect(yield* scope.commandMemoryKill(unit)).toBeUndefined();

        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1, capOoms: 1 });
        NodeFS.writeFileSync(NodePath.join(cgroupRoot, unit, "memory.max"), `${12 * GiB}\n`);
        NodeFS.writeFileSync(NodePath.join(cgroupRoot, unit, "memory.peak"), `${12 * GiB}\n`);
        expect(yield* scope.commandMemoryKill(unit)).toEqual({
          scope: "command",
          capBytes: 12 * GiB,
          peakBytes: 12 * GiB,
        });

        // A 10 GB file read reaches the cap many times and reclaims cache; only OOMs count.
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1, capOoms: 0 });
        expect((yield* scope.commandMemoryKill(unit))?.capBytes).toBeUndefined();
      }),
    ),
  );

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
        expect(yield* scope.memoryKill("a")).toBeUndefined();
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
              expect(yield* scope.memoryKill("a")).toBeDefined();
              units.delete(unit);
              expect(yield* scope.memoryKill("a")).toBeDefined();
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
      const agentPath = NodePath.join(bin, "agent");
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
      const launch = yield* scope.wrap({
        command: "agent",
        args: ["a b"],
        name: "t",
        threadId: "a",
        commandShells: ["zsh", "bash"],
      });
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

const launchClaude = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  scope.wrap({
    command: "agent",
    args: [],
    name: "claude",
    threadId,
    commandShells: ["bash", "zsh"],
    ...(env === undefined ? {} : { env }),
  });

const slicesStarted = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "call");

const collectWarnings = () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.layer(
    [
      Logger.make(({ message }) => {
        warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );
  return { warnings, logger };
};

describe("AgentScope command scopes", () => {
  it.effect("runs a session's commands beside the agent under the cap they share", () =>
    withFakeSystemd(({ scope, calls, stateDir, bin }) =>
      Effect.gen(function* () {
        const cap = scopeMemoryMax("agent", memory.total);

        const launch = yield* launchClaude(scope, "a");

        const id = unitOf(launch).slice("t3code-claude-".length, -".scope".length);
        const slice = `${ownedAgentSlice(stateDir).slice(0, -".slice".length)}-${id}.slice`;
        expect(sliceOf(launch)).toBe(slice);
        expect(slicesStarted(calls)).toEqual([
          [
            "--user",
            "call",
            "org.freedesktop.systemd1",
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "StartTransientUnit",
            "ssa(sv)a(sa(sv))",
            slice,
            "fail",
            "2",
            "MemoryMax",
            "t",
            String(cap),
            "MemorySwapMax",
            "t",
            "0",
            "0",
          ],
        ]);
        expect(launch.args).toContain("--property=OOMPolicy=kill");
        expect(launch.args.filter((arg) => arg.startsWith("--property=MemoryMax="))).toEqual([]);
        expect(launch.commandShell).toEqual({
          path: NodePath.join(stateDir, "agent-shells", "bash"),
          env: {
            T3CODE_SHELL_SCOPE_SHELL: NodePath.resolve(bin, "bash"),
            T3CODE_SHELL_SCOPE_SLICE: slice,
            T3CODE_SHELL_SCOPE_CAP: "12.0 GiB",
          },
        });
        expect(NodeFS.readFileSync(launch.commandShell!.path, "utf8")).toBe(
          commandShellScript({
            name: "bash",
            sh: "/bin/sh",
            systemdRun: NodePath.resolve(bin, "systemd-run"),
            systemctl: NodePath.resolve(bin, "systemctl"),
            runtimeDir: "/run/user/1",
            literalArgs: true,
          }),
        );
      }),
    ),
  );

  it.effect.each([{ literalArgs: true }, { literalArgs: false }])(
    "keeps command lines out of scope descriptions (literal arguments $literalArgs)",
    ({ literalArgs }) =>
      withFakeSystemd(
        ({ scope }) =>
          Effect.gen(function* () {
            const launch = yield* scope.wrap({
              command: "agent",
              args: ["--prompt", "${HOME} costs $$5"],
              name: "claude",
              threadId: "a",
              commandShells: ["bash"],
            });

            expect(launch.args).toContain("--description=T3.CodeShip claude");
            expect(launch.args.includes("--expand-environment=no")).toBe(literalArgs);
            const standIn = NodeFS.readFileSync(launch.commandShell!.path, "utf8");
            expect(standIn).toContain("--description='T3.CodeShip agent command'");
            expect(standIn.includes("--expand-environment=no")).toBe(literalArgs);
          }),
        { literalArgs },
      ),
  );

  it.effect("keeps arguments literal after a busy manager turned a scope away", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          yield* launchClaude(scope, "a");

          const launch = yield* launchClaude(scope, "b");

          expect(launch.args).toContain("--expand-environment=no");
          expect(NodeFS.readFileSync(launch.commandShell!.path, "utf8")).toContain(
            "--expand-environment=no",
          );
        }),
      { busyManager: true },
    ),
  );

  it.effect.skipIf(isWindowsHost)("lets only its owner run or change the command shell", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");

        const shellFile = launch.commandShell!.path;
        expect(NodeFS.statSync(shellFile).mode & 0o777).toBe(0o700);
        expect(NodeFS.statSync(NodePath.dirname(shellFile)).mode & 0o777).toBe(0o700);
      }),
    ),
  );

  it.effect("names no cap where the host manages agent memory", () =>
    withFakeSystemd(
      ({ scope, calls }) =>
        Effect.gen(function* () {
          const launch = yield* launchClaude(scope, "a");

          expect(slicesStarted(calls)[0]?.slice(8)).toEqual(["fail", "0", "0"]);
          expect(Object.keys(launch.commandShell?.env ?? {})).toEqual([
            "T3CODE_SHELL_SCOPE_SHELL",
            "T3CODE_SHELL_SCOPE_SLICE",
          ]);
        }),
      { memoryPolicy: "host-managed" },
    ),
  );

  it.effect("keeps the shell an outer session's stand-in runs commands in", () =>
    withFakeSystemd(({ scope, stateDir, bin }) =>
      Effect.gen(function* () {
        // A server one of an agent's commands started inherits that agent's stand-in.
        const launch = yield* launchClaude(scope, "a", {
          PATH: bin,
          CLAUDE_CODE_SHELL: "/outer/agent-shells/bash",
          T3CODE_SHELL_SCOPE_SHELL: NodePath.resolve(bin, "zsh"),
        });

        expect(launch.commandShell?.path).toBe(NodePath.join(stateDir, "agent-shells", "zsh"));
        expect(launch.commandShell?.env.T3CODE_SHELL_SCOPE_SHELL).toBe(
          NodePath.resolve(bin, "zsh"),
        );
      }),
    ),
  );

  it.effect.each([
    { failure: "no busctl", options: { noBusctl: true } },
    { failure: "no shell", options: { shells: [] } },
    { failure: "a refused slice", options: {} },
    { failure: "an unwritable shells folder", options: {} },
  ] as const)(
    "keeps commands in the agent's capped scope with $failure",
    ({ failure, options }) => {
      const { warnings, logger } = collectWarnings();
      return withFakeSystemd(
        ({ scope, stateDir, failingVerbs }) =>
          Effect.gen(function* () {
            if (failure === "a refused slice") failingVerbs.add("call");
            if (failure === "an unwritable shells folder") {
              NodeFS.writeFileSync(NodePath.join(stateDir, "agent-shells"), "");
            }

            const launch = yield* launchClaude(scope, "a");

            expect(launch.commandShell).toBeUndefined();
            expect(sliceOf(launch)).toBe(ownedAgentSlice(stateDir));
            expect(launch.args).toContain(
              `--property=MemoryMax=${scopeMemoryMax("agent", memory.total)}`,
            );
            expect(warnings.flat()).toContain("Agent commands share the agent's memory scope");
          }).pipe(Effect.provide(logger)),
        options,
      );
    },
  );

  it.effect(
    "keeps commands in the agent's scope where a command scope cannot die as one unit",
    () =>
      withFakeSystemd(
        ({ scope, calls, stateDir }) =>
          Effect.gen(function* () {
            const launch = yield* launchClaude(scope, "a");

            expect(launch.commandShell).toBeUndefined();
            expect(sliceOf(launch)).toBe(ownedAgentSlice(stateDir));
            expect(slicesStarted(calls)).toEqual([]);
          }),
        { oomPolicy: false },
      ),
  );

  it.effect("gives no stand-in to agents that pick no shell from their environment", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const codex = yield* launchCodex(scope, "b");

        expect([agent, codex].map((launch) => "commandShell" in launch)).toEqual([false, false]);
        expect(slicesStarted(calls)).toEqual([]);
      }),
    ),
  );

  it.effect("stops a session's commands with it once the agent is gone", () =>
    withFakeSystemd(({ scope, units, calls }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        // The agent exited; a command it left in the background still runs in its own scope.
        units.set(unitOf(launch), { activeState: "inactive", result: "success" });

        yield* scope.stop(unitOf(launch));
        yield* scope.stop(unitOf(launch));

        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", sliceOf(launch)]]);
      }),
    ),
  );

  it.effect("stops a session's commands even when systemd cannot show the agent", () =>
    withFakeSystemd(({ scope, calls, failingVerbs }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        failingVerbs.add("show");

        yield* scope.stop(unitOf(launch));

        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", sliceOf(launch)]]);
      }),
    ),
  );

  it.effect("stops the commands an agent killed between turns left, keeping its diagnosis", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        const slice = sliceOf(launch);
        exitedAgent(units, cgroupRoot, slice, {
          populated: true,
          oomKills: 1,
          capOoms: 1,
          groupKills: 1,
        });
        units.set(unitOf(launch), { activeState: "failed", result: "oom-kill" });

        yield* scope.stop(unitOf(launch));

        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", slice]]);
        expect((yield* scope.memoryKill("a"))?.capBytes).toBe(
          scopeMemoryMax("agent", memory.total),
        );
      }),
    ),
  );

  it.effect("stops a session's commands only once systemd records the agent's OOM kill", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        const slice = sliceOf(launch);
        exitedAgent(units, cgroupRoot, slice, {
          populated: true,
          oomKills: 1,
          capOoms: 1,
          groupKills: 1,
        });
        // The kernel counted the kill before systemd recorded the result.
        exitedAgent(units, cgroupRoot, unitOf(launch), { populated: true, oomKills: 1 });
        const stopping = yield* scope.stop(unitOf(launch)).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        expect(stopsOf(calls)).toEqual([]);

        units.set(unitOf(launch), { activeState: "failed", result: "oom-kill" });
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(stopping);

        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", slice]]);
        expect((yield* scope.memoryKill("a"))?.capBytes).toBe(
          scopeMemoryMax("agent", memory.total),
        );
      }),
    ),
  );

  it.effect("retries stopping a session's commands after a transient failure", () =>
    withFakeSystemd(({ scope, units, calls, failingVerbs, stopped }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        units.set(unitOf(launch), { activeState: "inactive", result: "success" });
        failingVerbs.add("stop");
        const stopping = yield* scope.stop(unitOf(launch)).pipe(Effect.forkChild);
        expect(yield* Queue.take(stopped)).toBe(sliceOf(launch));
        failingVerbs.delete("stop");

        yield* TestClock.adjust("1 second");
        yield* Fiber.join(stopping);

        expect(stopsOf(calls)).toEqual([
          ["--user", "stop", "--no-block", sliceOf(launch)],
          ["--user", "stop", "--no-block", sliceOf(launch)],
        ]);
      }),
    ),
  );

  it.effect("keeps a session's slice for the next stop when stopping it keeps failing", () => {
    const { warnings, logger } = collectWarnings();
    return withFakeSystemd(({ scope, units, calls, failingVerbs, stopped }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        units.set(unitOf(launch), { activeState: "inactive", result: "success" });
        failingVerbs.add("stop");
        const stopping = yield* scope.stop(unitOf(launch)).pipe(Effect.forkChild);
        yield* Queue.take(stopped);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(stopping);
        expect(warnings.flat()).toContain("Could not stop an exited agent's session slice");
        failingVerbs.delete("stop");

        yield* scope.stop(unitOf(launch));

        expect(stopsOf(calls)).toHaveLength(4);
      }).pipe(Effect.provide(logger)),
    );
  });

  it.effect("stops a replaced session's slice only once that session is gone", () =>
    withFakeSystemd(({ scope, units, calls, stopped }) =>
      Effect.gen(function* () {
        const first = yield* launchClaude(scope, "a");
        units.set(unitOf(first), { activeState: "active", result: "success" });
        const second = yield* launchClaude(scope, "a");
        units.set(unitOf(second), { activeState: "inactive", result: "success" });

        yield* scope.clear("a");

        expect(yield* Queue.take(stopped)).toBe(sliceOf(second));
        expect(stopsOf(calls).flat()).not.toContain(sliceOf(first));
        // The replaced session's own exit stops its slice.
        units.set(unitOf(first), { activeState: "inactive", result: "success" });
        yield* scope.stop(unitOf(first));
        expect(yield* Queue.take(stopped)).toBe(sliceOf(first));
      }),
    ),
  );

  it.effect("names the shared cap only for the kill that took the agent down", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const cap = scopeMemoryMax("agent", memory.total);
        const launch = yield* launchClaude(scope, "a");
        const unit = unitOf(launch);
        const slice = sliceOf(launch);
        // A review's probe ran out of memory at the cap: only its own scope died.
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        exitedAgent(units, cgroupRoot, slice, {
          populated: true,
          oomKills: 1,
          capOoms: 1,
          groupKills: 1,
        });
        expect(yield* scope.memoryKill("a")).toBeUndefined();

        // A later turn's agent outgrew the cap itself.
        units.set(unit, { activeState: "failed", result: "oom-kill" });
        exitedAgent(units, cgroupRoot, slice, {
          populated: false,
          oomKills: 2,
          capOoms: 2,
          groupKills: 2,
        });
        NodeFS.writeFileSync(NodePath.join(cgroupRoot, slice, "memory.peak"), `${cap}\n`);
        const killed = yield* scope.memoryKill("a");

        expect(killed).toEqual({ scope: "claude", capBytes: cap, peakBytes: cap });
        expect(memoryKillFailure(killed!).code).toBe("memory_cap_exceeded");
      }),
    ),
  );

  it.effect("does not blame the shared cap when host pressure picked the agent", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        exitedAgent(units, cgroupRoot, unitOf(launch), { populated: true, oomKills: 0 });
        exitedAgent(units, cgroupRoot, sliceOf(launch), {
          populated: true,
          oomKills: 1,
          capOoms: 1,
        });
        expect(yield* scope.memoryKill("a")).toBeUndefined();
        units.set(unitOf(launch), { activeState: "failed", result: "oom-kill" });

        const killed = yield* scope.memoryKill("a");

        expect(killed?.capBytes).toBeUndefined();
      }),
    ),
  );

  it.effect.each([
    {
      when: "a command hit it and host pressure took the agent",
      slice: { populated: true, oomKills: 2, capOoms: 1, groupKills: 2 },
    },
    {
      when: "two allocations failed at it for one command's kill",
      slice: { populated: true, oomKills: 2, capOoms: 2, groupKills: 2 },
    },
    {
      when: "the kernel does not count group kills",
      slice: { populated: true, oomKills: 1, capOoms: 1, groupKills: "uncounted" },
    },
    {
      when: "the session's OOM counters are unreadable",
      slice: { populated: true, oomKills: undefined },
    },
  ] as const)("does not blame the shared cap when $when", ({ slice }) =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        exitedAgent(units, cgroupRoot, sliceOf(launch), slice);
        // A command's peak at the shared cap says nothing of the agent's death.
        NodeFS.writeFileSync(
          NodePath.join(cgroupRoot, sliceOf(launch), "memory.peak"),
          `${scopeMemoryMax("agent", memory.total)}\n`,
        );
        units.set(unitOf(launch), { activeState: "failed", result: "oom-kill" });

        const killed = yield* scope.memoryKill("a");

        expect(killed?.capBytes).toBeUndefined();
      }),
    ),
  );

  it.effect("keeps the agent's own kill when it lands during a turn end's read", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        const unit = unitOf(launch);
        const slice = sliceOf(launch);
        exitedAgent(units, cgroupRoot, slice, { populated: true, oomKills: 0 });
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        // The kernel counts the OOM at the cap before it picks the agent to kill.
        units.get(unit)!.beforeShow = () =>
          Effect.sync(() => {
            delete units.get(unit)!.beforeShow;
            exitedAgent(units, cgroupRoot, slice, {
              populated: true,
              oomKills: 1,
              capOoms: 1,
              groupKills: 1,
            });
          });
        expect(yield* scope.memoryKill("a")).toBeUndefined();
        units.set(unit, { activeState: "failed", result: "oom-kill" });

        const killed = yield* scope.memoryKill("a");

        expect(killed?.capBytes).toBe(scopeMemoryMax("agent", memory.total));
      }),
    ),
  );

  it.effect("diagnoses an agent's death once when its exit and a turn end ask together", () => {
    const { warnings, logger } = collectWarnings();
    return withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const cap = scopeMemoryMax("agent", memory.total);
        const launch = yield* launchClaude(scope, "a");
        exitedAgent(units, cgroupRoot, sliceOf(launch), {
          populated: false,
          oomKills: 1,
          capOoms: 1,
          groupKills: 1,
        });
        const held = yield* Queue.unbounded<void>();
        const release = yield* Deferred.make<void>();
        units.set(unitOf(launch), {
          activeState: "failed",
          result: "oom-kill",
          beforeShow: () =>
            Queue.offer(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        });
        const first = yield* scope.memoryKill("a").pipe(Effect.forkChild);
        yield* Queue.take(held);
        // Started at once, so it asks while the first is still reading.
        const second = yield* scope
          .memoryKill("a")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);

        const kills = [yield* Fiber.join(first), yield* Fiber.join(second)];

        expect(kills.map((kill) => kill?.capBytes)).toEqual([cap, cap]);
        expect(
          warnings.flat().filter((message) => message === "Agent scope was killed: out of memory"),
        ).toHaveLength(1);
      }).pipe(Effect.provide(logger)),
    );
  });

  it.effect("Force stop kills every command through systemd where the kernel cannot", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        exitedAgent(units, cgroupRoot, unitOf(launch), { populated: true, oomKills: 0 });
        // Before Linux 5.14 a cgroup has no cgroup.kill to write.
        units.set(sliceOf(launch), {
          activeState: "active",
          result: "success",
          controlGroup: "/without-cgroup-kill",
        });

        expect(yield* scope.kill("a")).toBe(true);

        expect(calls.filter(([, verb]) => verb === "kill")).toEqual([
          ["--user", "kill", "--signal=SIGKILL", sliceOf(launch)],
        ]);
      }),
    ),
  );

  it.effect("Force stop kills the agent with every command it runs", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const launch = yield* launchClaude(scope, "a");
        exitedAgent(units, cgroupRoot, unitOf(launch), { populated: true, oomKills: 0 });
        exitedAgent(units, cgroupRoot, sliceOf(launch), { populated: true, oomKills: 0 });

        expect(yield* scope.kill("a")).toBe(true);

        expect(
          NodeFS.readFileSync(NodePath.join(cgroupRoot, sliceOf(launch), "cgroup.kill"), "utf8"),
        ).toBe("1");
      }),
    ),
  );

  it.effect("stops the empty session slices a killed server left", () => {
    const { warnings, logger } = collectWarnings();
    return withFakeSystemd(
      ({ calls, stateDir }) =>
        Effect.sync(() => {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          expect(warnings.flat()).not.toContain("Stopping agents left by a previous server");
        }),
      { leftovers: "empty" },
    ).pipe(Effect.provide(logger));
  });
});
