// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Node subprocess protocol.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { runWindowsSetupWalk } from "./install-worktree-dependencies.ts";
import {
  checkWindowsWorktreeFiles,
  formatWindowsWalkProgress,
  removeWindowsDependencyStage,
  WINDOWS_WALK_MAX_ENTRIES,
  WINDOWS_WALK_MIN_RATE_PER_SEC,
  windowsWalkBudgetMs,
  WindowsWorktreeInspectionError,
  type WindowsWorktreeProgress,
} from "./windows-worktree-files.ts";
import {
  SETUP_HEARTBEAT_MS,
  SETUP_STEP_LIMIT_MS,
  SETUP_TOTAL_LIMIT_MS,
  setupCheck,
  startSetupHeartbeat,
} from "./worktree-setup-progress.ts";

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
          return { dotnet, cscDll, refDlls };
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

function launchMockChild<T>(
  start: () => Promise<T>,
  options: { useFakeTimers?: boolean } = { useFakeTimers: true },
) {
  if (options.useFakeTimers !== false) vi.useFakeTimers();
  vi.stubEnv("SystemRoot", String.raw`C:\Windows`);

  const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
    stdin: NodeStream.PassThrough;
    stdout: NodeStream.PassThrough;
    stderr: NodeStream.PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new NodeStream.PassThrough();
  child.stdout = new NodeStream.PassThrough();
  child.stderr = new NodeStream.PassThrough();
  child.kill = vi.fn();

  const stdinChunks: string[] = [];
  child.stdin.on("data", (chunk: Buffer | string) => {
    stdinChunks.push(chunk.toString());
  });
  const sendInput = vi.spyOn(child.stdin, "end");

  vi.mocked(NodeChildProcess.spawn).mockImplementation(
    () => child as unknown as NodeChildProcess.ChildProcess,
  );
  const result = start();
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
    result,
    readEmbeddedCSharp,
    readPayload,
    close: (code: number | null = 0, signal: NodeJS.Signals | null = null) =>
      child.emit("close", code, signal),
  };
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
    "compiles the embedded C# 5 walker source without errors or warnings",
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
  });

  it("preserves TimeoutError identity through setupCheck while treating file refusals as changed files", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);

    const makeChild = () => {
      const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        stdin: NodeStream.PassThrough;
        stdout: NodeStream.PassThrough;
        stderr: NodeStream.PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdin = new NodeStream.PassThrough();
      child.stdout = new NodeStream.PassThrough();
      child.stderr = new NodeStream.PassThrough();
      child.kill = vi.fn();
      vi.mocked(NodeChildProcess.spawn).mockReturnValueOnce(
        child as unknown as NodeChildProcess.ChildProcess,
      );
      return child;
    };

    const timedOutChild = makeChild();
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

    const refusalChild = makeChild();
    const refusalCheck = setupCheck("Checking the installed dependencies", async (signal) => {
      await checkWindowsWorktreeFiles(root, { scanTimeoutMs: 30_000, signal });
      return true;
    });
    refusalChild.stdout.write("ready\n");
    refusalChild.stdout.write(
      `${JSON.stringify({ type: "refusal", check: "private-stream", path: "node_modules/a.js" })}\n`,
    );
    refusalChild.emit("close", 0, null);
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

    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const throwWriteChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
      stdin: NodeStream.PassThrough;
      stdout: NodeStream.PassThrough;
      stderr: NodeStream.PassThrough;
      kill: ReturnType<typeof vi.fn>;
    };
    throwWriteChild.stdin = new NodeStream.PassThrough();
    throwWriteChild.stdout = new NodeStream.PassThrough();
    throwWriteChild.stderr = new NodeStream.PassThrough();
    throwWriteChild.kill = vi.fn();
    vi.spyOn(throwWriteChild.stdin, "write").mockImplementation(() => {
      throw new Error("write EPIPE");
    });
    vi.mocked(NodeChildProcess.spawn).mockReturnValueOnce(
      throwWriteChild as unknown as NodeChildProcess.ChildProcess,
    );
    await expect(checkWindowsWorktreeFiles(root, { scanTimeoutMs })).rejects.toMatchObject({
      check: "powershell-input",
    });
    expect(throwWriteChild.kill).toHaveBeenCalledOnce();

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

  it("formats live progress with peak opens, queue depth, CPU, projected overruns, and final summaries", () => {
    expect(
      formatWindowsWalkProgress(
        {
          type: "progress",
          entries: 50_000,
          rate: 250,
          elapsedMs: 200_000,
          workers: 8,
          maxWorkers: 12,
          activeWalkers: 2,
          peakInFlight: 8,
          openDirs: 19,
          peakOpenDirs: 25,
          queueDepth: 4,
          avgOpenMs: 24.5,
          cpuMs: 3200,
          projectedTotalMs: 840_000,
          projectedOverrunMs: 240_000,
        },
        "inspect",
      ),
    ).toBe(
      "50000 entries (250 entries/s, 8/12 workers, peak 8 opens, 19 open dirs, queue 4, avg open 24.5 ms, cpu 3.2 s, 2 active walkers, est. 14.0 min, projected overrun +4.0 min)",
    );

    expect(
      formatWindowsWalkProgress(
        {
          type: "done",
          entries: 212_005,
          rate: 1069,
          elapsedMs: 198_400,
          workers: 12,
          maxWorkers: 12,
          activeWalkers: 1,
          peakInFlight: 12,
          openDirs: 0,
          peakOpenDirs: 31,
          queueDepth: 0,
          avgOpenMs: 7.2,
          cpuMs: 21_000,
        },
        "remove",
      ),
    ).toBe(
      "removed 212005 entries in 198.4 s (1069 entries/s, peak 12 opens, peak 31 open dirs, avg open 7.2 ms, cpu 21.0 s)",
    );
  });

  it("centralizes bounded walk hints, live progress reporting, and budget exhaustion in runWindowsSetupWalk", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-walk-hint-"));
    onTestFinished(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
    const worktreeDir = NodePath.join(tempDir, "wt");
    const commonDir = NodePath.join(tempDir, "common");
    await NodeFSP.mkdir(worktreeDir, { recursive: true });
    await NodeFSP.mkdir(commonDir, { recursive: true });
    const lockContent = "lockfileVersion: '9.0'\n";
    await NodeFSP.writeFile(NodePath.join(worktreeDir, "pnpm-lock.yaml"), lockContent, "utf8");
    const lockHash = NodeCrypto.createHash("sha256").update(lockContent).digest("hex");

    // Oversized hint file (> 4 KiB) is ignored nonfatally.
    const hintPath = NodePath.join(commonDir, "t3-windows-walk-hint.json");
    await NodeFSP.writeFile(hintPath, " ".repeat(5 * 1024), "utf8");

    const lines: string[] = [];
    const stopHeartbeat = startSetupHeartbeat((text) => lines.push(text));
    onTestFinished(stopHeartbeat);

    const oversized = launchMockChild(
      () =>
        runWindowsSetupWalk({
          worktree: worktreeDir,
          root,
          commonDir,
          mode: "inspect",
          cancelPolicy: "none",
          saveHint: true,
          inspectOptions: { privateStage: true },
        }),
      { useFakeTimers: false },
    );
    await vi.waitFor(() => expect(NodeChildProcess.spawn).toHaveBeenCalledOnce());
    oversized.stdout.write("ready\n");
    expect(oversized.readPayload().expectedEntries).toBeUndefined();
    oversized.stdout.write(
      `${progressPayload({ entries: 100_000, queueDepth: 7, cpuMs: 4100 })}\n`,
    );
    oversized.stdout.write(`${donePayload({ entries: 212_005, rate: 1060 })}\n`);
    oversized.close(0);
    await expect(oversized.result).resolves.toBeGreaterThan(0);

    expect(
      lines.some(
        (line) =>
          line.includes("peak 12 opens") && line.includes("queue 7") && line.includes("cpu 4.1 s"),
      ),
    ).toBe(true);
    const savedHint = JSON.parse(await NodeFSP.readFile(hintPath, "utf8"));
    expect(savedHint).toEqual({ lockfileHash: lockHash, entries: 212_005 });

    // Saved valid hint is reused on the next walk, capped by WINDOWS_WALK_MAX_ENTRIES.
    expect(savedHint.entries).toBeLessThanOrEqual(WINDOWS_WALK_MAX_ENTRIES);
    vi.mocked(NodeChildProcess.spawn).mockClear();
    const hinted = launchMockChild(
      () =>
        runWindowsSetupWalk({
          worktree: worktreeDir,
          root,
          commonDir,
          mode: "remove",
          cancelPolicy: "setup",
          remove: { id: 9n, expectedVolumeSerial: 77n },
        }),
      { useFakeTimers: false },
    );
    await vi.waitFor(() => expect(NodeChildProcess.spawn).toHaveBeenCalledOnce());
    hinted.stdout.write("ready\n");
    expect(hinted.readPayload()).toMatchObject({
      removeStageId: "9",
      expectedVolumeSerial: "77",
      expectedEntries: 212_005,
    });
    hinted.stdout.write(`${donePayload({ entries: 212_005 })}\n`);
    hinted.close(0);
    await expect(hinted.result).resolves.toBeGreaterThan(0);

    // Symlinked hint file is rejected nonfatally by lstat / O_NOFOLLOW.
    const outsideHint = NodePath.join(tempDir, "outside-hint.json");
    await NodeFSP.writeFile(
      outsideHint,
      JSON.stringify({ lockfileHash: lockHash, entries: 123_456 }),
      "utf8",
    );
    await NodeFSP.unlink(hintPath);
    await NodeFSP.symlink(outsideHint, hintPath);
    vi.mocked(NodeChildProcess.spawn).mockClear();
    const symlinked = launchMockChild(
      () =>
        runWindowsSetupWalk({
          worktree: worktreeDir,
          root,
          commonDir,
          mode: "inspect",
          cancelPolicy: "setup",
        }),
      { useFakeTimers: false },
    );
    await vi.waitFor(() => expect(NodeChildProcess.spawn).toHaveBeenCalledOnce());
    symlinked.stdout.write("ready\n");
    expect(symlinked.readPayload().expectedEntries).toBeUndefined();
    symlinked.stdout.write(`${donePayload()}\n`);
    symlinked.close(0);
    await expect(symlinked.result).resolves.toBeGreaterThan(0);

    // Exhausted shared setup deadline fails closed immediately without spawning PowerShell.
    stopHeartbeat();
    vi.useFakeTimers();
    const stopTimed = startSetupHeartbeat(() => undefined);
    onTestFinished(stopTimed);
    vi.advanceTimersByTime(SETUP_TOTAL_LIMIT_MS);
    vi.mocked(NodeChildProcess.spawn).mockClear();
    await expect(
      runWindowsSetupWalk({
        worktree: worktreeDir,
        root,
        commonDir,
        mode: "inspect",
        cancelPolicy: "setup",
      }),
    ).rejects.toMatchObject({ name: "TimeoutError", check: "scan-timeout" });
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
  });
});
