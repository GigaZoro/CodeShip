// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Node subprocess protocol.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  checkWindowsWorktreeFiles,
  removeWindowsDependencyStage,
  WINDOWS_WALK_MIN_RATE_PER_SEC,
  windowsWalkBudgetMs,
  WindowsWorktreeInspectionError,
  type WindowsWorktreeProgress,
} from "./windows-worktree-files.ts";
import { SETUP_HEARTBEAT_MS, SETUP_STEP_LIMIT_MS, setupCheck } from "./worktree-setup-progress.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "win32",
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
interface LocalRoslynCompiler {
  readonly dotnet: string;
  readonly cscDll: string;
  readonly refDlls: readonly string[];
  readonly tfm: string;
  readonly runtimeVersion: string;
}

function findLocalRoslynCompiler(): LocalRoslynCompiler | null {
  const exe = isWindowsHost ? "dotnet.exe" : "dotnet";
  const candidates = [
    process.env.DOTNET_ROOT,
    NodePath.join(NodeOS.homedir(), ".dotnet"),
    "/usr/local/share/dotnet",
    "/usr/share/dotnet",
    String.raw`C:\Program Files\dotnet`,
  ].filter((entry): entry is string => Boolean(entry));
  for (const rootDir of candidates) {
    const dotnet = NodePath.join(rootDir, exe);
    const sdkRoot = NodePath.join(rootDir, "sdk");
    const packRoot = NodePath.join(rootDir, "packs", "Microsoft.NETCore.App.Ref");
    if (!NodeFS.existsSync(dotnet) || !NodeFS.existsSync(sdkRoot) || !NodeFS.existsSync(packRoot)) {
      continue;
    }
    const cscDll = NodeFS.readdirSync(sdkRoot)
      .sort()
      .reverse()
      .map((version) => NodePath.join(sdkRoot, version, "Roslyn", "bincore", "csc.dll"))
      .find((candidate) => NodeFS.existsSync(candidate));
    if (!cscDll) continue;
    for (const version of NodeFS.readdirSync(packRoot).sort().reverse()) {
      const refBase = NodePath.join(packRoot, version, "ref");
      if (!NodeFS.existsSync(refBase)) continue;
      for (const tfm of NodeFS.readdirSync(refBase).sort().reverse()) {
        const tfmDir = NodePath.join(refBase, tfm);
        if (
          NodeFS.existsSync(NodePath.join(tfmDir, "System.Security.Principal.Windows.dll")) &&
          NodeFS.existsSync(NodePath.join(tfmDir, "System.Security.AccessControl.dll"))
        ) {
          const refDlls = NodeFS.readdirSync(tfmDir)
            .filter((name) => name.endsWith(".dll"))
            .map((name) => NodePath.join(tfmDir, name));
          return { dotnet, cscDll, refDlls, tfm, runtimeVersion: version };
        }
      }
    }
  }
  return null;
}

const localRoslyn = findLocalRoslynCompiler();

const root = String.raw`C:\worktree`;
const scanTimeoutMs = 15_000;

const donePayload = (overrides: Partial<WindowsWorktreeProgress> = {}) =>
  JSON.stringify({
    type: "done",
    entries: 120,
    rate: 1200,
    elapsedMs: 100,
    workers: 12,
    maxWorkers: 12,
    activeWalkers: 1,
    peakInFlight: 8,
    openDirs: 0,
    peakOpenDirs: 6,
    queueDepth: 0,
    avgOpenMs: 2.5,
    cpuMs: 15,
    ...overrides,
  });

const progressPayload = (overrides: Partial<WindowsWorktreeProgress> = {}) =>
  JSON.stringify({
    type: "progress",
    entries: 50_000,
    rate: 1000,
    elapsedMs: 50_000,
    workers: 12,
    maxWorkers: 12,
    activeWalkers: 1,
    peakInFlight: 12,
    openDirs: 14,
    peakOpenDirs: 18,
    queueDepth: 5,
    avgOpenMs: 7.4,
    cpuMs: 2200,
    ...overrides,
  });

type MockChildProcess = NodeEvents.EventEmitter & {
  stdin: NodeStream.PassThrough;
  stdout: NodeStream.PassThrough;
  stderr: NodeStream.PassThrough;
  kill: ReturnType<typeof vi.fn>;
};

function createMockChild(
  options: {
    readonly configure?: (child: MockChildProcess) => void;
    readonly onSpawn?: () => void;
    readonly once?: boolean;
  } = {},
) {
  const child = new NodeEvents.EventEmitter() as MockChildProcess;
  child.stdin = new NodeStream.PassThrough();
  child.stdout = new NodeStream.PassThrough();
  child.stderr = new NodeStream.PassThrough();
  child.kill = vi.fn();

  const stdinChunks: string[] = [];
  child.stdin.on("data", (chunk: Buffer | string) => {
    stdinChunks.push(chunk.toString());
  });
  const sendInput = vi.spyOn(child.stdin, "end");
  options.configure?.(child);

  const spawnImpl = () => {
    options.onSpawn?.();
    return child as unknown as NodeChildProcess.ChildProcess;
  };
  if (options.once) {
    vi.mocked(NodeChildProcess.spawn).mockImplementationOnce(spawnImpl);
  } else {
    vi.mocked(NodeChildProcess.spawn).mockImplementation(spawnImpl);
  }

  const readEmbeddedCSharp = () => {
    const joined = stdinChunks.join("");
    const firstNewline = joined.indexOf("\n");
    if (firstNewline === -1) return undefined;
    return Buffer.from(joined.slice(0, firstNewline), "base64").toString("utf8");
  };
  const readPayload = () => {
    const joined = stdinChunks.join("");
    const firstNewline = joined.indexOf("\n");
    return firstNewline === -1 ? undefined : JSON.parse(joined.slice(firstNewline + 1));
  };
  return {
    child,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    sendInput,
    kill: child.kill,
    readEmbeddedCSharp,
    readPayload,
    close: (code: number | null = 0, signal: NodeJS.Signals | null = null) =>
      child.emit("close", code, signal),
  };
}

function launchMockChild<T>(
  start: () => Promise<T>,
  options: {
    readonly useFakeTimers?: boolean;
    readonly configure?: (child: MockChildProcess) => void;
    readonly onSpawn?: () => void;
  } = { useFakeTimers: true },
) {
  if (options.useFakeTimers !== false) vi.useFakeTimers();
  vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
  const mock = createMockChild({
    ...(options.configure ? { configure: options.configure } : {}),
    ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
  });
  const result = start();
  return { ...mock, result };
}

function launchInspector(options: Parameters<typeof checkWindowsWorktreeFiles>[1] = {}) {
  return launchMockChild(() => checkWindowsWorktreeFiles(root, { scanTimeoutMs, ...options }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("Windows worktree inspection", () => {
  it("starts the scan deadline only after PowerShell finishes bootstrapping", async () => {
    const events: WindowsWorktreeProgress[] = [];
    const { stdout, sendInput, kill, result, close } = launchInspector({
      onProgress: (event) => events.push(event),
    });

    vi.advanceTimersByTime(scanTimeoutMs + 1);
    expect(sendInput).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    stdout.write("rea");
    stdout.write("dy\n");
    expect(sendInput).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(scanTimeoutMs - 1);
    stdout.write(`${donePayload()}\n`);
    close(0);

    await expect(result).resolves.toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("done");
    vi.advanceTimersByTime(1);
    expect(kill).not.toHaveBeenCalled();
  });

  it("refuses an unfinished scan once its own deadline expires", async () => {
    const { stdout, kill, result } = launchInspector();
    const rejected = expect(result).rejects.toMatchObject({ check: "scan-timeout" });

    stdout.write("ready\n");
    vi.advanceTimersByTime(scanTimeoutMs);

    await rejected;
    expect(kill).toHaveBeenCalledOnce();
  });

  it("refuses a stalled PowerShell bootstrap after the shared bootstrap budget", async () => {
    const { kill, result } = launchInspector();
    const rejected = expect(result).rejects.toMatchObject({ check: "bootstrap-timeout" });

    vi.advanceTimersByTime(SETUP_STEP_LIMIT_MS);

    await rejected;
    expect(kill).toHaveBeenCalledOnce();
  });

  it("gives start-up and the scan one step limit between them", async () => {
    const { stdout, kill, result } = launchMockChild(() => checkWindowsWorktreeFiles(root));
    const rejected = expect(result).rejects.toMatchObject({ check: "scan-timeout" });

    vi.advanceTimersByTime(SETUP_STEP_LIMIT_MS - 60_000);
    stdout.write("ready\n");
    vi.advanceTimersByTime(59_999);
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(kill).toHaveBeenCalledOnce();

    await rejected;
  });

  it("tells an inspection that ran out of time from a PowerShell that failed", async () => {
    const stopped = launchInspector();
    stopped.stdout.write("ready\n");
    vi.advanceTimersByTime(scanTimeoutMs);
    await expect(stopped.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "scan-timeout",
    });

    const failed = launchInspector();
    failed.close(1);
    await expect(failed.result).rejects.toMatchObject({
      name: "Error",
      check: "powershell-exit/1",
    });
  });

  it("streams more than 64 KiB of NDJSON progress lines without overflowing a process buffer", async () => {
    const events: WindowsWorktreeProgress[] = [];
    const { stdout, result, close } = launchInspector({
      onProgress: (event) => events.push(event),
    });

    stdout.write("ready\n");
    let totalBytes = 0;
    for (let i = 1; i <= 500; i++) {
      const line = `${progressPayload({ entries: i * 400, elapsedMs: i * 500 })}\n`;
      totalBytes += Buffer.byteLength(line);
      stdout.write(line);
    }
    expect(totalBytes).toBeGreaterThan(64 * 1024);
    stdout.write(`${donePayload({ entries: 212_005, rate: 1060 })}\n`);
    close(0);

    await expect(result).resolves.toBeUndefined();
    expect(events).toHaveLength(501);
    expect(events[0]?.type).toBe("progress");
    expect(events.at(-1)).toMatchObject({ type: "done", entries: 212_005, rate: 1060 });
  });

  it("kills the child when a single stdout line exceeds the bounded line limit", async () => {
    const { stdout, kill, result } = launchInspector();
    const rejected = expect(result).rejects.toMatchObject({ check: "powershell-output-limit" });

    stdout.write("ready\n");
    stdout.write("x".repeat(16 * 1024 + 1));

    await rejected;
    expect(kill).toHaveBeenCalledOnce();
  });

  it.runIf(localRoslyn !== null)(
    "compiles the embedded C# 5 walker source without warnings and backs off under sustained slow I/O",
    async () => {
      const { stdout, result, readEmbeddedCSharp, close } = launchMockChild(
        () => checkWindowsWorktreeFiles(root, { scanTimeoutMs }),
        { useFakeTimers: false },
      );
      const source = readEmbeddedCSharp();
      stdout.write("ready\n");
      stdout.write(`${donePayload()}\n`);
      close(0);
      await expect(result).resolves.toBeUndefined();

      expect(source).toBeTruthy();
      expect(source).not.toContain("${");

      const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-walker-cs-"));
      onTestFinished(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
      const sourceFile = NodePath.join(tempDir, "WorktreeFiles.cs");
      const outDll = NodePath.join(tempDir, "WorktreeFiles.dll");
      await NodeFSP.writeFile(sourceFile, source!, "utf8");

      const compiled = NodeChildProcess.spawnSync(
        localRoslyn!.dotnet,
        [
          localRoslyn!.cscDll,
          "-target:library",
          "-langversion:5",
          "-warn:4",
          "-warnaserror",
          `-out:${outDll}`,
          ...localRoslyn!.refDlls.map((dll) => `-r:${dll}`),
          sourceFile,
        ],
        { encoding: "utf8" },
      );
      expect(compiled.status, `${compiled.stdout}\n${compiled.stderr}`).toBe(0);

      // Exercise the compiled latency-window retention and backoff math directly:
      // 8 workers at 125 ms/open produce 16 samples per 250 ms tick (retained until 500 ms / 32 samples),
      // and ultra-slow I/O (10 samples over 2000 ms) also triggers backoff.
      const driverFile = NodePath.join(tempDir, "LatencyCheck.cs");
      const driverDll = NodePath.join(tempDir, "LatencyCheck.dll");
      const runtimeConfig = NodePath.join(tempDir, "LatencyCheck.runtimeconfig.json");
      await NodeFSP.writeFile(
        driverFile,
        [
          "using System;",
          "class LatencyCheck {",
          "  static void Assert(bool ok, string msg) { if (!ok) throw new Exception(msg); }",
          "  static void Main() {",
          '    Assert(!WorktreeFiles.ShouldSampleLatencyWindow(16, 250), "16@250ms must retain");',
          '    Assert(WorktreeFiles.ShouldSampleLatencyWindow(32, 500), "32@500ms must sample");',
          '    Assert(!WorktreeFiles.ShouldSampleLatencyWindow(7, 2000), "7@2000ms must retain");',
          '    Assert(WorktreeFiles.ShouldSampleLatencyWindow(8, 2000), "8@2000ms must sample");',
          '    Assert(WorktreeFiles.AdjustLatencyCap(12, 12, 125.0) == 10, "125ms backoff 12->10");',
          '    Assert(WorktreeFiles.AdjustLatencyCap(4, 12, 125.0) == 2, "125ms severe floor 2");',
          '    Assert(WorktreeFiles.AdjustLatencyCap(4, 12, 45.0) == 4, "45ms moderate floor 4");',
          '    Assert(WorktreeFiles.AdjustLatencyCap(6, 12, 10.0) == 7, "10ms recovery +1");',
          "  }",
          "}",
        ].join("\n"),
        "utf8",
      );
      await NodeFSP.writeFile(
        runtimeConfig,
        JSON.stringify({
          runtimeOptions: {
            tfm: localRoslyn!.tfm,
            rollForward: "LatestPatch",
            framework: {
              name: "Microsoft.NETCore.App",
              version: localRoslyn!.runtimeVersion,
            },
          },
        }),
        "utf8",
      );
      const driverCompiled = NodeChildProcess.spawnSync(
        localRoslyn!.dotnet,
        [
          localRoslyn!.cscDll,
          "-target:exe",
          "-langversion:5",
          `-out:${driverDll}`,
          `-r:${outDll}`,
          ...localRoslyn!.refDlls.map((dll) => `-r:${dll}`),
          driverFile,
        ],
        { encoding: "utf8" },
      );
      expect(driverCompiled.status, `${driverCompiled.stdout}\n${driverCompiled.stderr}`).toBe(0);
      const executed = NodeChildProcess.spawnSync(localRoslyn!.dotnet, [driverDll], {
        encoding: "utf8",
      });
      expect(executed.status, `${executed.stdout}\n${executed.stderr}`).toBe(0);
    },
  );

  it("enforces totalTimeoutMs across bootstrap and scanning without overrunning", async () => {
    const bootstrapCapped = launchInspector({ scanTimeoutMs: 60_000, totalTimeoutMs: 5_000 });
    const bootstrapRejected = expect(bootstrapCapped.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "bootstrap-timeout",
    });
    vi.advanceTimersByTime(5_000);
    await bootstrapRejected;
    expect(bootstrapCapped.kill).toHaveBeenCalledOnce();

    const sharedDeadline = launchInspector({ scanTimeoutMs: 60_000, totalTimeoutMs: 10_000 });
    vi.advanceTimersByTime(4_000);
    sharedDeadline.stdout.write("ready\n");
    expect(sharedDeadline.readPayload()).toMatchObject({ budgetMs: 6_000 });
    const scanRejected = expect(sharedDeadline.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "scan-timeout",
    });
    vi.advanceTimersByTime(6_000);
    await scanRejected;
    expect(sharedDeadline.kill).toHaveBeenCalledOnce();

    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.mocked(NodeChildProcess.spawn).mockClear();
    await expect(checkWindowsWorktreeFiles(root, { totalTimeoutMs: 0 })).rejects.toMatchObject({
      name: "TimeoutError",
      check: "scan-timeout",
    });
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();

    // Synchronous spawn latency is subtracted from the bootstrap timer against the absolute deadline.
    const slowSpawn = launchMockChild(
      () => checkWindowsWorktreeFiles(root, { scanTimeoutMs: 60_000, totalTimeoutMs: 100 }),
      { onSpawn: () => vi.advanceTimersByTime(40) },
    );
    const slowSpawnRejected = expect(slowSpawn.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "bootstrap-timeout",
    });
    vi.advanceTimersByTime(59);
    expect(slowSpawn.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await slowSpawnRejected;
    expect(slowSpawn.kill).toHaveBeenCalledOnce();

    // If spawn itself consumes the whole deadline, reject immediately without writing to stdin.
    const exhaustedSpawn = launchMockChild(
      () => checkWindowsWorktreeFiles(root, { scanTimeoutMs: 60_000, totalTimeoutMs: 100 }),
      { onSpawn: () => vi.advanceTimersByTime(100) },
    );
    await expect(exhaustedSpawn.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "bootstrap-timeout",
    });
    expect(exhaustedSpawn.kill).toHaveBeenCalledOnce();
    expect(exhaustedSpawn.readEmbeddedCSharp()).toBeUndefined();
  });

  it("preserves TimeoutError identity through setupCheck while treating file refusals as changed files", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);

    const timedOutChild = createMockChild({ once: true });
    const timedOutCheck = setupCheck("Checking the installed dependencies", async (signal) => {
      await checkWindowsWorktreeFiles(root, { scanTimeoutMs: 30_000, signal });
      return true;
    });
    const timedOutExpectation = expect(timedOutCheck).rejects.toMatchObject({
      name: "TimeoutError",
      check: "scan-timeout",
    });
    timedOutChild.stdout.write("ready\n");
    vi.advanceTimersByTime(30_000);
    await timedOutExpectation;
    expect(timedOutChild.kill).toHaveBeenCalledOnce();

    const refusalChild = createMockChild({ once: true });
    const refusalCheck = setupCheck("Checking the installed dependencies", async (signal) => {
      await checkWindowsWorktreeFiles(root, { scanTimeoutMs: 30_000, signal });
      return true;
    });
    refusalChild.stdout.write("ready\n");
    refusalChild.stdout.write(
      `${JSON.stringify({ type: "refusal", check: "private-stream", path: "node_modules/a.js" })}\n`,
    );
    refusalChild.close(0, null);
    await expect(refusalCheck).resolves.toBe(false);
  });

  it("reports typed errors for sync spawn throw, stdout/stderr pipe errors, stdin, signal kill, nonzero exit, and abort", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.mocked(NodeChildProcess.spawn).mockImplementationOnce(() => {
      throw new Error("spawn EACCES");
    });
    await expect(checkWindowsWorktreeFiles(root, { scanTimeoutMs })).rejects.toMatchObject({
      check: "powershell-spawn",
    });

    const spawned = launchInspector();
    const spawnRejected = expect(spawned.result).rejects.toMatchObject({
      check: "powershell-spawn",
    });
    spawned.child.emit("error", new Error("ENOENT"));
    await spawnRejected;

    const inputBroken = launchInspector();
    const inputRejected = expect(inputBroken.result).rejects.toMatchObject({
      check: "powershell-input",
    });
    inputBroken.stdin.emit("error", new Error("EPIPE"));
    await inputRejected;

    const stdoutBroken = launchInspector();
    const stdoutRejected = expect(stdoutBroken.result).rejects.toMatchObject({
      check: "powershell-output",
    });
    stdoutBroken.stdout.emit("error", new Error("EIO"));
    await stdoutRejected;
    expect(stdoutBroken.kill).toHaveBeenCalledOnce();

    const stderrBroken = launchInspector();
    const stderrRejected = expect(stderrBroken.result).rejects.toMatchObject({
      check: "powershell-output",
    });
    stderrBroken.stderr.emit("error", new Error("EIO"));
    await stderrRejected;
    expect(stderrBroken.kill).toHaveBeenCalledOnce();

    const throwWrite = launchMockChild(() => checkWindowsWorktreeFiles(root, { scanTimeoutMs }), {
      configure: (child) => {
        vi.spyOn(child.stdin, "write").mockImplementation(() => {
          throw new Error("write EPIPE");
        });
      },
    });
    await expect(throwWrite.result).rejects.toMatchObject({
      check: "powershell-input",
    });
    expect(throwWrite.kill).toHaveBeenCalledOnce();

    const killed = launchInspector();
    killed.stdout.write("ready\n");
    killed.close(null, "SIGTERM");
    await expect(killed.result).rejects.toMatchObject({ check: "powershell-killed" });

    const exited = launchInspector();
    exited.stdout.write("ready\n");
    exited.close(1, null);
    await expect(exited.result).rejects.toMatchObject({ check: "powershell-exit/1" });

    const controller = new AbortController();
    const aborted = launchInspector({ signal: controller.signal });
    aborted.stdout.write("ready\n");
    controller.abort(new Error("cancelled"));
    await expect(aborted.result).rejects.toMatchObject({ check: "scan-aborted" });
    expect(aborted.kill).toHaveBeenCalledOnce();

    const timeoutController = new AbortController();
    const timedOut = launchInspector({ signal: timeoutController.signal });
    timedOut.stdout.write("ready\n");
    timeoutController.abort(new DOMException("Timed out", "TimeoutError"));
    await expect(timedOut.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "scan-timeout",
    });
    expect(timedOut.kill).toHaveBeenCalledOnce();
  });

  it("parses structured refusal details with refused attribute bits and relative path", async () => {
    const { stdout, result, close } = launchInspector();

    stdout.write("ready\n");
    stdout.write(
      `${JSON.stringify({
        type: "refusal",
        check: "unsupported-attributes",
        bits: 0x1000,
        path: "node_modules/.pnpm-workspace-state-v1.json",
      })}\n`,
    );
    close(0);

    const error = await result.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WindowsWorktreeInspectionError);
    expect(error).toMatchObject({
      check: "unsupported-attributes",
      refusedAttributes: 0x1000,
      entryPath: "node_modules/.pnpm-workspace-state-v1.json",
      detail: "unsupported-attributes 0x1000 at node_modules/.pnpm-workspace-state-v1.json",
      message:
        "Windows worktree inspection failed (unsupported-attributes 0x1000 at node_modules/.pnpm-workspace-state-v1.json)",
    });
  });

  it("keeps check codes distinct from entry paths and sanitizes control characters and long paths", async () => {
    const first = launchInspector();
    first.stdout.write("ready\n");
    first.stdout.write(
      `${JSON.stringify({ type: "refusal", check: "reparse-root", path: "." })}\n`,
    );
    first.close(0);
    await expect(first.result).rejects.toMatchObject({
      check: "reparse-root",
      entryPath: ".",
      detail: "reparse-root at .",
      message: "Windows worktree inspection failed (reparse-root at .)",
    });

    const second = launchInspector();
    second.stdout.write("ready\n");
    second.stdout.write(
      `${JSON.stringify({
        type: "refusal",
        check: "private-stream",
        path: 'dir/пакет"\n\x1b[31mname',
      })}\n`,
    );
    second.close(0);
    await expect(second.result).rejects.toMatchObject({
      check: "private-stream",
      entryPath: 'dir/пакет"\\u000a\\u001b[31mname',
      detail: 'private-stream at dir/пакет"\\u000a\\u001b[31mname',
      message:
        'Windows worktree inspection failed (private-stream at dir/пакет"\\u000a\\u001b[31mname)',
    });

    const longPath = "a".repeat(200) + "/" + "b".repeat(200);
    const third = launchInspector();
    third.stdout.write("ready\n");
    third.stdout.write(
      `${JSON.stringify({ type: "refusal", check: "open-entry/5", path: longPath })}\n`,
    );
    third.close(0);
    await expect(third.result).rejects.toMatchObject({
      check: "open-entry/5",
      entryPath: `${longPath.slice(0, 140)}...${longPath.slice(-217)}`,
    });
  });

  it("says what clears a refusal that stopping a writer cannot", () => {
    const fixes = Object.fromEntries(
      [
        "private-stream",
        "explicit-ace",
        "unsupported-attributes",
        "entry-owner",
        "open-entry/5",
        "open-entry/2",
        "open-entry/32",
        "read-streams/33",
        "read-streams/1117",
        "read-extended-attributes/-1073741790",
        "reparse-point",
        "powershell-bootstrap",
        "powershell-spawn",
        "powershell-exit/5",
        "powershell-killed",
        "powershell-output",
        "powershell-output-limit",
        "concurrency-permit/5",
        "bootstrap-timeout",
        "scan-timeout",
        "scan-aborted",
      ].map((check) => {
        const { clearing, tool, code } = new WindowsWorktreeInspectionError(check);
        return [check, clearing ?? tool ?? code];
      }),
    );
    expect(fixes).toEqual({
      "private-stream": "alternate data streams",
      "explicit-ace": "access rules that its folder does not pass on",
      "unsupported-attributes": "unsupported file attributes",
      "entry-owner": "EPERM",
      "open-entry/5": "EACCES",
      "open-entry/2": undefined,
      "open-entry/32": undefined,
      "read-streams/33": undefined,
      "read-streams/1117": "EIO",
      "read-extended-attributes/-1073741790": "EIO",
      "reparse-point": "EIO",
      "powershell-bootstrap": "Windows PowerShell",
      "powershell-spawn": "Windows PowerShell",
      "powershell-exit/5": "Windows PowerShell",
      "powershell-killed": "Windows PowerShell",
      "powershell-output": "Windows PowerShell",
      "powershell-output-limit": "Windows PowerShell",
      "concurrency-permit/5": String.raw`Windows PowerShell with write access to %LOCALAPPDATA%\CodeShip\worktree-walk-permits`,
      "bootstrap-timeout": undefined,
      "scan-timeout": undefined,
      "scan-aborted": undefined,
    });
  });

  it("rejects malformed or pre-ready refusal payloads as incomplete-result while preserving bootstrap errors", async () => {
    for (const payload of [
      'ready\n{"type":"refusal","check":"unsupported-attributes","bits":0,"path":"a"}\n',
      'ready\n{"type":"refusal","check":"unsupported-attributes","path":"a"}\n',
      'ready\n{"type":"refusal","check":"private-stream"}\n',
      'ready\n{"type":"refusal","check":"unsupported-attributes","extra":true}\n',
      'ready\n{"type":"refusal","check":"verified"}\n',
      "ready\n{not-json}\n",
      '{"type":"refusal","check":"private-stream","path":"a"}\n',
    ]) {
      const { stdout, result, close } = launchInspector();
      stdout.write(payload);
      close(0);
      await expect(result).rejects.toMatchObject({ check: "incomplete-result" });
    }

    const bootstrap = launchInspector();
    bootstrap.stdout.write("powershell-bootstrap");
    bootstrap.close(0);
    await expect(bootstrap.result).rejects.toMatchObject({
      check: "powershell-bootstrap",
      detail: "powershell-bootstrap",
    });

    const postReadyBootstrap = launchInspector();
    postReadyBootstrap.stdout.write("ready\npowershell-bootstrap");
    postReadyBootstrap.close(0);
    await expect(postReadyBootstrap.result).rejects.toMatchObject({
      check: "powershell-bootstrap",
      detail: "powershell-bootstrap",
    });
  });

  async function runLimitedOrdinaryWorker(tree: string, patchSource: (source: string) => string) {
    const stat = await NodeFSP.lstat(tree, { bigint: true });
    const worker = launchMockChild(
      () =>
        removeWindowsDependencyStage(tree, stat.ino, undefined, {
          expectedVolumeSerial: stat.dev,
          ordinaryTree: true,
        }),
      { useFakeTimers: false },
    );
    const [executable, args] = vi.mocked(NodeChildProcess.spawn).mock.calls.at(-1)!;
    const source = worker.readEmbeddedCSharp()!;
    worker.stdout.write("ready\n");
    worker.stdout.write(`${donePayload()}\n`);
    worker.close(0);
    await worker.result;
    // Ask Windows for an unsupported information class in just this worker.
    // All opens, permission checks, attribute updates and deletes use real handles.
    const limited = patchSource(source);
    const payload = JSON.stringify(worker.readPayload()).replace(
      /[^\x20-\x7e]/g,
      (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
    );
    return NodeChildProcess.spawnSync(executable, args, {
      windowsHide: true,
      encoding: "utf8",
      timeout: 60_000,
      input: Buffer.from(limited).toString("base64") + "\n" + payload,
    });
  }

  it.runIf(isWindowsHost).each([
    ["tag query", "FileAttributeTagInfo, worker.Buffer"],
    ["extended disposition", "FileDispositionInfoEx, ref flags"],
  ] as const)("deletes a read-only file without support for %s", async (_feature, call) => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ordinary-volume-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const tree = NodePath.join(temp, "checkout");
    const file = NodePath.join(tree, "object");
    await NodeFSP.mkdir(tree);
    await NodeFSP.writeFile(file, "read-only", { mode: 0o444 });
    await NodeFSP.chmod(file, 0o444);
    const run = await runLimitedOrdinaryWorker(tree, (source) => {
      expect(source).toContain(call);
      return source.replace(call, call.replace(/^[^,]+/, "Int32.MaxValue"));
    });
    expect(run.status, run.stderr).toBe(0);
    expect(NodeFS.existsSync(tree), run.stdout).toBe(false);
  });

  it.runIf(isWindowsHost)(
    "refuses to alter a read-only hard link shared outside the stage without extended disposition",
    async () => {
      const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ordinary-hardlink-"));
      onTestFinished(async () => {
        await NodeFSP.chmod(NodePath.join(temp, "outside"), 0o666).catch(() => {});
        await NodeFSP.rm(temp, { recursive: true, force: true });
      });
      const tree = NodePath.join(temp, "checkout");
      const file = NodePath.join(tree, "shared");
      const outside = NodePath.join(temp, "outside");
      await NodeFSP.mkdir(tree);
      await NodeFSP.writeFile(file, "shared-read-only", { mode: 0o444 });
      await NodeFSP.chmod(file, 0o444);
      await NodeFSP.link(file, outside);
      const call = "FileDispositionInfoEx, ref flags";
      const run = await runLimitedOrdinaryWorker(tree, (source) => {
        expect(source).toContain(call);
        return source.replace(call, "Int32.MaxValue, ref flags");
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('{"type":"refusal","check":"remove-entry/5","path":"shared"}');
      expect(run.stdout).not.toContain('"type":"done"');
      expect(NodeFS.existsSync(file)).toBe(true);
      expect(NodeFS.existsSync(outside)).toBe(true);
      expect((await NodeFSP.stat(outside)).mode & 0o222).toBe(0);
    },
  );

  it.runIf(isWindowsHost)(
    "restores read-only attributes when fallback plain delete fails",
    async () => {
      const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ordinary-restore-ro-"));
      onTestFinished(async () => {
        await NodeFSP.chmod(NodePath.join(temp, "checkout", "object"), 0o666).catch(() => {});
        await NodeFSP.rm(temp, { recursive: true, force: true });
      });
      const tree = NodePath.join(temp, "checkout");
      const file = NodePath.join(tree, "object");
      await NodeFSP.mkdir(tree);
      await NodeFSP.writeFile(file, "read-only", { mode: 0o444 });
      await NodeFSP.chmod(file, 0o444);
      const exCall = "FileDispositionInfoEx, ref flags";
      const plainCall =
        "if (SetFileInformationByHandle(handle, FileDispositionInfo, ref flags, 4)) return;";
      const run = await runLimitedOrdinaryWorker(tree, (source) => {
        expect(source).toContain(exCall);
        expect(source).toContain(plainCall);
        return source
          .replace(exCall, "Int32.MaxValue, ref flags")
          .replace(
            plainCall,
            "if (SetFileInformationByHandle(handle, Int32.MaxValue, ref flags, 4)) return;",
          );
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('{"type":"refusal","check":"remove-entry/87","path":"object"}');
      expect(run.stdout).not.toContain('"type":"done"');
      expect(NodeFS.existsSync(file)).toBe(true);
      expect((await NodeFSP.stat(file)).mode & 0o222).toBe(0);
    },
  );

  it("allows a network share only for ordinary handle-based deletion", async () => {
    const share = String.raw`\\fileserver\dev\checkout`;
    await expect(removeWindowsDependencyStage(share, 42n)).rejects.toMatchObject({
      check: "local-ntfs-required",
    });
    const removal = launchMockChild(() =>
      removeWindowsDependencyStage(share, 42n, undefined, {
        ordinaryTree: true,
        expectedVolumeSerial: 71n,
      }),
    );
    removal.stdout.write("ready\n");
    expect(removal.readPayload()).toMatchObject({
      root: share,
      ordinaryTree: true,
      expectedVolumeSerial: "71",
      removeStageId: "42",
    });
    removal.stdout.write(`${donePayload()}\n`);
    removal.close(0);
    await expect(removal.result).resolves.toBeUndefined();
  });

  it("does not deliver the first busy file until the other workers have exited", async () => {
    const removal = launchMockChild(() =>
      removeWindowsDependencyStage(root, 42n, undefined, { keepGitFile: true }),
    );
    removal.stdout.write("ready\n");
    expect(removal.readPayload().keepGitFile).toBe(true);
    const result = removal.result.catch((error: unknown) => error);
    removal.stdout.write('{"type":"refusal","check":"open-entry/32","path":"held.txt"}\n');
    removal.child.emit("exit", 0, null);
    expect(await Promise.race([result, Promise.resolve().then(() => "pending")])).toBe("pending");
    removal.close(0);
    await expect(result).resolves.toMatchObject({ check: "open-entry/32", entryPath: "held.txt" });
  });

  it("keeps a cancelled removal pending until its process closes", async () => {
    const controller = new AbortController();
    const removal = launchMockChild(() =>
      removeWindowsDependencyStage(root, 42n, undefined, { signal: controller.signal }),
    );
    removal.stdout.write("ready\n");
    const result = removal.result.catch((error: unknown) => error);
    controller.abort();
    expect(removal.kill).toHaveBeenCalledOnce();
    expect(await Promise.race([result, Promise.resolve().then(() => "pending")])).toBe("pending");
    removal.close(null, "SIGTERM");
    await expect(result).resolves.toMatchObject({ check: "scan-aborted" });
  });

  it("passes removal volume serial, budget, expected entries, concurrency namespace, and worker config to PowerShell", async () => {
    const { stdout, result, readPayload, close } = launchMockChild(() =>
      removeWindowsDependencyStage(root, 42n, 1_700_000_000_000_000_000n, {
        expectedVolumeSerial: 987654321n,
        expectedEntries: 212_005,
        maxWorkers: 8,
        hostConcurrencyNamespace: "test-cap-ns",
        hostWorkerCap: 6,
        progressIntervalMs: 30_000,
      }),
    );

    stdout.write("ready\n");
    const payload = readPayload();
    expect(payload).toMatchObject({
      root,
      removeStageId: "42",
      finished: "17000000000000000",
      expectedVolumeSerial: "987654321",
      maxWorkers: 8,
      hostConcurrencyNamespace: "test-cap-ns",
      hostWorkerCap: 6,
      progressIntervalMs: 30_000,
      expectedEntries: 212_005,
      budgetMs: windowsWalkBudgetMs({ expectedEntries: 212_005 }),
    });
    stdout.write(`${donePayload()}\n`);
    close(0);
    await expect(result).resolves.toBeUndefined();
  });

  it("uses the shared heartbeat and step limit constants for default budget derivation", async () => {
    expect(windowsWalkBudgetMs()).toBe(SETUP_STEP_LIMIT_MS);
    expect(windowsWalkBudgetMs({ maxBudgetMs: 0 })).toBe(0);
    expect(windowsWalkBudgetMs({ expectedEntries: 212_005, maxBudgetMs: -5 })).toBe(0);
    expect(windowsWalkBudgetMs({ expectedEntries: 212_005 })).toBe(
      Math.ceil((212_005 / WINDOWS_WALK_MIN_RATE_PER_SEC) * 1000),
    );
    expect(windowsWalkBudgetMs({ expectedEntries: 212_005 })).toBeLessThan(SETUP_STEP_LIMIT_MS);
    expect(windowsWalkBudgetMs({ expectedEntries: 20 })).toBe(60_000);
    expect(windowsWalkBudgetMs({ expectedEntries: 500_000 })).toBe(SETUP_STEP_LIMIT_MS);
    expect(windowsWalkBudgetMs({ expectedEntries: 212_005, maxBudgetMs: 180_000 })).toBe(180_000);

    const { stdout, result, readPayload, close } = launchMockChild(() =>
      checkWindowsWorktreeFiles(root),
    );
    stdout.write("ready\n");
    expect(readPayload()).toMatchObject({
      progressIntervalMs: SETUP_HEARTBEAT_MS,
      budgetMs: SETUP_STEP_LIMIT_MS,
    });
    stdout.write(`${donePayload()}\n`);
    close(0);
    await expect(result).resolves.toBeUndefined();
  });
});
