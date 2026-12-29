// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope, agentScopeCommand, memoryKillFailure } from "@t3tools/shared/AgentScope";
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
  cpuWeight?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    /** systemctl verbs that fail, each with the reason it prints. */
    readonly failingVerbs: Map<string, string>;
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
    setPropertyFails = false,
    runtimeDir = "/run/user/1",
    memoryPolicy,
    leftovers = false,
    liveOwner = false,
    noBinSh = false,
    noScopes = false,
    selfCgroup,
    selfCpuWeight,
    existingParentCpuWeight,
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly showFails?: boolean;
    readonly setPropertyFails?: boolean;
    readonly runtimeDir?: string;
    readonly memoryPolicy?: string;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly selfCgroup?: string | undefined;
    readonly selfCpuWeight?: string | undefined;
    readonly existingParentCpuWeight?: string | undefined;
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
    const failingVerbs = new Map<string, string>();
    if (showFails) failingVerbs.set("show", "");
    if (setPropertyFails) failingVerbs.set("set-property", "");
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
          const refusal = failingVerbs.get(verb!);
          if (refusal !== undefined) return { ...output("", 1), stderr: refusal };
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb === "set-property") {
            const slice = args[3]!;
            const cpuWeight = args.find((arg) => arg.startsWith("CPUWeight="))?.split("=")[1];
            if (cpuWeight !== undefined) {
              units.set(slice, {
                ...(units.get(slice) ?? { activeState: "active", result: "success" }),
                cpuWeight,
              });
            }
          }
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\nCPUWeight=[not set]\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `ControlGroup=${state.controlGroup ?? ""}\n` +
                  `MemoryPeak=${state.memoryPeak ?? "[not set]"}\n` +
                  `CPUWeight=${state.cpuWeight ?? "[not set]"}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    if (existingParentCpuWeight !== undefined) {
      units.set("app-t3code.slice", {
        activeState: "active",
        result: "success",
        cpuWeight: existingParentCpuWeight,
      });
    }
    if (selfCgroup !== undefined && selfCpuWeight !== undefined) {
      const cgroupLine = selfCgroup
        .split(/\r?\n/)
        .find((line) => line.startsWith("0::"))
        ?.slice(3)
        .trim();
      if (cgroupLine) {
        const dir = NodePath.join(cgroupRoot, cgroupLine);
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "cpu.weight"), selfCpuWeight);
      }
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
        readFileString: (path, encoding) =>
          path === "/proc/self/cgroup"
            ? selfCgroup === undefined
              ? fileSystem.readFileString(NodePath.join(bin, "missing-proc-cgroup"), encoding)
              : Effect.succeed(selfCgroup)
            : fileSystem.readFileString(toFakeCgroup(path), encoding),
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
  {
    populated,
    oomKills,
    capOoms = 0,
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly capOoms?: number;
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
      `low 0\nhigh 0\nmax 7\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events.local"),
      `low 0\nhigh 0\nmax 7\noom ${capOoms}\noom_kill ${Math.min(capOoms, oomKills)}\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

const SERVICE_CGROUP =
  "0::/user.slice/user-1001.slice/user@1001.service/app.slice/t3code.service\n";
const DESKTOP_CGROUP =
  "0::/user.slice/user-1001.slice/user@1001.service/app.slice/t3code-desktop.scope\n";
// What a server sees in a cgroup namespace rooted at its own user manager.
const NAMESPACED_SERVICE_CGROUP = "0::/app.slice/t3code.service\n";
const NAMESPACED_DESKTOP_CGROUP = "0::/app.slice/t3code-desktop.scope\n";
const parentSliceWrites = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls
    .filter(([, verb, , slice]) => verb === "set-property" && slice === "app-t3code.slice")
    .map((args) => args.slice(4));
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

  it.effect.each([
    {
      label: "service at weight 1000 yields 100",
      selfCgroup: SERVICE_CGROUP,
      selfCpuWeight: "1000\n",
      expected: ["CPUWeight=100", "IOWeight=10", "TasksMax=25%"],
    },
    {
      label: "container user manager service at weight 1000 yields 100",
      selfCgroup: "0::/user@1000.service/app.slice/t3code.service\n",
      selfCpuWeight: "1000\n",
      expected: ["CPUWeight=100", "IOWeight=10", "TasksMax=25%"],
    },
    {
      label: "service in a user manager's own cgroup namespace at weight 1000 yields 100",
      selfCgroup: NAMESPACED_SERVICE_CGROUP,
      selfCpuWeight: "1000\n",
      expected: ["CPUWeight=100", "IOWeight=10", "TasksMax=25%"],
    },
    {
      label: "desktop app in a user manager's own cgroup namespace at weight 1000 yields 100",
      selfCgroup: NAMESPACED_DESKTOP_CGROUP,
      selfCpuWeight: "1000\n",
      expected: ["CPUWeight=100", "IOWeight=10", "TasksMax=25%"],
    },
    {
      label: "service at default weight 100 yields 10",
      selfCgroup: SERVICE_CGROUP,
      selfCpuWeight: "100\n",
      expected: ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"],
    },
    {
      label: "service below 100 floors at 10",
      selfCgroup: SERVICE_CGROUP,
      selfCpuWeight: "50\n",
      expected: ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"],
    },
    {
      label: "hybrid cgroup file with 0:: before v1 lines reads weight",
      selfCgroup:
        "0::/user.slice/user-1001.slice/user@1001.service/app.slice/t3code.service\n1:name=systemd:/user.slice\n",
      selfCpuWeight: "1000\n",
      expected: ["CPUWeight=100", "IOWeight=10", "TasksMax=25%"],
    },
  ])(
    "scales app-t3code.slice CPUWeight from a direct app.slice server unit ($label)",
    ({ selfCgroup, selfCpuWeight, expected }) =>
      withFakeSystemd(
        ({ calls }) =>
          Effect.sync(() => {
            expect(parentSliceWrites(calls)[0]).toEqual(expected);
          }),
        { selfCgroup, selfCpuWeight },
      ),
  );

  it.effect.each([
    {
      label: "dev server nested inside an agent scope",
      selfCgroup:
        "0::/user.slice/user-1001.slice/user@1001.service/app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-2d16ab2d1e51.slice/t3code-acp-1.scope\n",
      selfCpuWeight: "1000\n",
    },
    {
      label: "dev server nested inside an agent scope of a user manager's own cgroup namespace",
      selfCgroup:
        "0::/app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-2d16ab2d1e51.slice/t3code-acp-1.scope\n",
      selfCpuWeight: "1000\n",
    },
    {
      label: "slice directly in app.slice",
      selfCgroup: "0::/app.slice/app-t3code.slice\n",
      selfCpuWeight: "1000\n",
    },
    {
      label: "container's own app.slice below another root",
      selfCgroup: "0::/machine.slice/app.slice/t3code.service\n",
      selfCpuWeight: "1000\n",
    },
    {
      label: "SSH session scope",
      selfCgroup: "0::/user.slice/user-1001.slice/session-3.scope\n",
      selfCpuWeight: "1000\n",
    },
    {
      label: "container root cgroup",
      selfCgroup: "0::/\n",
      selfCpuWeight: "1000\n",
    },
    {
      label: "missing cpu.weight file",
      selfCgroup: SERVICE_CGROUP,
      selfCpuWeight: undefined,
    },
    {
      label: "invalid cpu.weight value",
      selfCgroup: SERVICE_CGROUP,
      selfCpuWeight: "not-a-number\n",
    },
    {
      label: "out-of-range cpu.weight value",
      selfCgroup: SERVICE_CGROUP,
      selfCpuWeight: "10001\n",
    },
  ])(
    "preserves an existing app-t3code.slice CPUWeight when server weight is unknown ($label)",
    ({ selfCgroup, selfCpuWeight }) =>
      Effect.gen(function* () {
        yield* withFakeSystemd(
          ({ calls }) =>
            Effect.sync(() => {
              expect(parentSliceWrites(calls)[0]).toEqual(["IOWeight=10", "TasksMax=25%"]);
            }),
          { selfCgroup, selfCpuWeight, existingParentCpuWeight: "100" },
        );
        yield* withFakeSystemd(
          ({ calls }) =>
            Effect.sync(() => {
              expect(parentSliceWrites(calls)[0]).toEqual([
                "CPUWeight=10",
                "IOWeight=10",
                "TasksMax=25%",
              ]);
            }),
          { selfCgroup, selfCpuWeight },
        );
      }),
  );

  it.effect(
    "preserves a higher existing app-t3code.slice CPUWeight across separate stateDirs and raises a lower one",
    () =>
      Effect.gen(function* () {
        for (const liveOwner of [true, false]) {
          yield* withFakeSystemd(
            ({ calls }) =>
              Effect.sync(() => {
                expect(parentSliceWrites(calls)[0]).toEqual(["IOWeight=10", "TasksMax=25%"]);
              }),
            {
              selfCgroup: DESKTOP_CGROUP,
              selfCpuWeight: "100\n",
              existingParentCpuWeight: "100",
              liveOwner,
            },
          );
        }
        for (const selfCgroup of [
          SERVICE_CGROUP,
          DESKTOP_CGROUP,
          NAMESPACED_SERVICE_CGROUP,
          NAMESPACED_DESKTOP_CGROUP,
        ]) {
          yield* withFakeSystemd(
            ({ calls }) =>
              Effect.sync(() => {
                expect(parentSliceWrites(calls)[0]).toEqual([
                  "CPUWeight=100",
                  "IOWeight=10",
                  "TasksMax=25%",
                ]);
              }),
            {
              selfCgroup,
              selfCpuWeight: "1000\n",
              existingParentCpuWeight: "10",
              liveOwner: false,
            },
          );
        }
      }),
  );

  it.effect.each([
    { label: "idle", existingParentCpuWeight: "idle" },
    { label: "empty", existingParentCpuWeight: "" },
    { label: "out of range", existingParentCpuWeight: "10001" },
  ])(
    "leaves an app-t3code.slice CPUWeight it cannot compare alone ($label)",
    ({ existingParentCpuWeight }) =>
      Effect.gen(function* () {
        for (const selfCpuWeight of ["1000\n", undefined]) {
          yield* withFakeSystemd(
            ({ calls }) =>
              Effect.sync(() => {
                expect(parentSliceWrites(calls)[0]).toEqual(["IOWeight=10", "TasksMax=25%"]);
              }),
            { selfCgroup: SERVICE_CGROUP, selfCpuWeight, existingParentCpuWeight },
          );
        }
      }),
  );

  it.effect(
    "omits CPUWeight when reading existing app-t3code.slice weight fails, even with a known server weight",
    () =>
      Effect.gen(function* () {
        for (const liveOwner of [true, false]) {
          yield* withFakeSystemd(
            ({ calls }) =>
              Effect.sync(() => {
                expect(parentSliceWrites(calls)[0]).toEqual(["IOWeight=10", "TasksMax=25%"]);
              }),
            {
              selfCgroup: SERVICE_CGROUP,
              selfCpuWeight: "100\n",
              showFails: true,
              liveOwner,
            },
          );
        }
      }),
  );

  it.effect.each([
    { label: "written", options: {}, reported: 100 },
    { label: "refused by systemd", options: { setPropertyFails: true }, reported: "not applied" },
    {
      label: "already high enough",
      options: { existingParentCpuWeight: "100" },
      reported: "preserved",
    },
  ])(
    "logs the app-t3code.slice CPUWeight a start really applied ($label)",
    ({ options, reported }) => {
      const messages: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        messages.push(message);
      });
      return withFakeSystemd(() => Effect.void, {
        selfCgroup: SERVICE_CGROUP,
        selfCpuWeight: "1000\n",
        ...options,
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            expect(messages).toContainEqual([
              "Agent scopes are on",
              expect.objectContaining({ parentCpuWeight: reported }),
            ]);
          }),
        ),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
    },
  );

  it.effect(
    "raises the shared slice's CPUWeight at the next launch only when its configured weight is lower",
    () =>
      withFakeSystemd(
        ({ scope, calls, cgroupRoot, failingVerbs, units }) =>
          Effect.gen(function* () {
            const parentGroup = NodePath.join(
              cgroupRoot,
              "user.slice/user-1001.slice/user@1001.service/app.slice/app-t3code.slice",
            );
            NodeFS.mkdirSync(parentGroup, { recursive: true });
            const launchAt = Effect.fn(function* (cpuWeight: string, liveWeight = cpuWeight) {
              units.set("app-t3code.slice", {
                activeState: "active",
                result: "success",
                cpuWeight,
              });
              NodeFS.writeFileSync(NodePath.join(parentGroup, "cpu.weight"), `${liveWeight}\n`);
              const before = calls.length;
              yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
              return parentSliceWrites(calls.slice(before));
            });
            expect(yield* launchAt("100")).toEqual([]);
            expect(yield* launchAt("10")).toEqual([["CPUWeight=100"]]);
            expect(yield* launchAt("200")).toEqual([]);
            // While systemd starts up, StartupCPUWeight replaces the configured weight in the cgroup.
            expect(yield* launchAt("200", "10")).toEqual([]);
            expect(yield* launchAt("10", "200")).toEqual([["CPUWeight=100"]]);
            expect(yield* launchAt("idle", "0")).toEqual([]);

            failingVerbs.set("set-property", "");
            expect(yield* launchAt("10")).toEqual([["CPUWeight=100"]]);
            failingVerbs.delete("set-property");
            expect(yield* launchAt("10")).toEqual([["CPUWeight=100"]]);
          }),
        {
          selfCgroup: SERVICE_CGROUP,
          selfCpuWeight: "1000\n",
        },
      ),
  );

  it.effect(
    "gives an unset shared slice its default CPUWeight at the next launch when the server's own weight is unknown",
    () =>
      withFakeSystemd(
        ({ scope, calls, units }) =>
          Effect.gen(function* () {
            const launchAt = Effect.fn(function* (cpuWeight?: string) {
              units.set("app-t3code.slice", {
                activeState: "active",
                result: "success",
                ...(cpuWeight === undefined ? {} : { cpuWeight }),
              });
              const before = calls.length;
              yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
              return parentSliceWrites(calls.slice(before));
            });
            expect(yield* launchAt()).toEqual([["CPUWeight=10"]]);
            expect(yield* launchAt("5")).toEqual([]);
            expect(yield* launchAt("100")).toEqual([]);
            expect(yield* launchAt("idle")).toEqual([]);
          }),
        { selfCgroup: "0::/user.slice/user-1001.slice/session-3.scope\n" },
      ),
  );

  it.effect.each([
    { label: "known", selfCpuWeight: "1000\n", expected: "CPUWeight=100" },
    { label: "unknown", selfCpuWeight: undefined, expected: "CPUWeight=10" },
  ])(
    "sets the shared slice's CPUWeight at the next launch after the start could not read it (own weight $label)",
    ({ selfCpuWeight, expected }) =>
      withFakeSystemd(
        ({ scope, calls, failingVerbs }) =>
          Effect.gen(function* () {
            const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
            yield* launch;
            expect(parentSliceWrites(calls)).toEqual([["IOWeight=10", "TasksMax=25%"]]);
            failingVerbs.delete("show");
            yield* launch;
            yield* launch;
            expect(parentSliceWrites(calls).slice(1)).toEqual([[expected]]);
          }),
        { selfCgroup: SERVICE_CGROUP, selfCpuWeight, showFails: true },
      ),
  );

  it.effect("logs a refused slice limit once per reason while every launch retries it", () => {
    const refusals: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      const [text, details] = Array.isArray(message) ? message : [message];
      if (text === "Could not set resource limits on an agents slice") refusals.push(details);
    });
    return withFakeSystemd(
      ({ scope, calls, failingVerbs, units }) =>
        Effect.gen(function* () {
          const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const takeRefusals = () => refusals.splice(0);
          const parent = (stderr: string) =>
            expect.objectContaining({ slice: "app-t3code.slice", stderr });
          const agents = (stderr: string) =>
            expect.objectContaining({ slice: "app-t3code-agents.slice", stderr });
          expect(takeRefusals()).toEqual([agents(""), parent("")]);

          const before = calls.length;
          yield* launch;
          yield* launch;
          const retries = calls.slice(before).filter(([, verb]) => verb === "set-property");
          expect(retries.map(([, , , slice]) => slice)).toEqual([
            "app-t3code-agents.slice",
            "app-t3code.slice",
            "app-t3code-agents.slice",
            "app-t3code.slice",
          ]);
          expect(takeRefusals()).toEqual([]);

          failingVerbs.set("set-property", "Access denied");
          yield* launch;
          yield* launch;
          expect(takeRefusals()).toEqual([agents("Access denied"), parent("Access denied")]);

          failingVerbs.delete("set-property");
          yield* launch;
          units.set("app-t3code.slice", {
            activeState: "active",
            result: "success",
            cpuWeight: "10",
          });
          failingVerbs.set("set-property", "Access denied");
          yield* launch;
          yield* launch;
          expect(takeRefusals()).toEqual([parent("Access denied")]);
        }),
      { selfCgroup: SERVICE_CGROUP, selfCpuWeight: "1000\n", setPropertyFails: true },
    ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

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
        failingVerbs.set("set-property", "");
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

  it.effect.each([
    ["without a control group", "exit-code", true],
    ["with an empty control group", "", true],
    ["whose stop timed out", "timeout", "killed"],
  ] as const)(
    "counts a failed command scope %s as stopped and resets it",
    ([shape, result, stopped]) =>
      withFakeSystemd(({ scope, units, cgroupRoot, calls }) =>
        Effect.gen(function* () {
          const unit = "t3code-command-owned.scope";
          if (shape === "with an empty control group") {
            exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: undefined });
            units.get(unit)!.activeState = "failed";
          } else {
            units.set(unit, { activeState: "failed", result });
          }
          expect(yield* scope.stopCommand(unit)).toBe(stopped);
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
