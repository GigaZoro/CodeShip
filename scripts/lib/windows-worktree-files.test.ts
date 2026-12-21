// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Node subprocess protocol.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  checkWindowsWorktreeFiles,
  formatWindowsWalkProgress,
  removeWindowsDependencyStage,
  WINDOWS_WALK_MIN_RATE_PER_SEC,
  windowsWalkBudgetMs,
  WindowsWorktreeInspectionError,
  type WindowsWorktreeProgress,
} from "./windows-worktree-files.ts";
import { SETUP_HEARTBEAT_MS, SETUP_STEP_LIMIT_MS } from "./worktree-setup-progress.ts";

vi.mock("node:os", () => ({ platform: () => "win32" }));
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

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

function launchMockChild(
  start: () => Promise<void>,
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

  it("reports typed errors for spawn, stdin, signal kill, nonzero exit, and abort", async () => {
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
    await expect(timedOut.result).rejects.toMatchObject({ check: "scan-timeout" });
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

  it("passes removal volume serial, budget, expected entries, and worker config to PowerShell", async () => {
    const { stdout, result, readPayload, close } = launchMockChild(() =>
      removeWindowsDependencyStage(root, 42n, 1_700_000_000_000_000_000n, {
        expectedVolumeSerial: 987654321n,
        expectedEntries: 212_005,
        maxWorkers: 8,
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

  it("formats live progress, projected overruns, and final inspection or removal summaries", () => {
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
      "50000 entries (250 entries/s, 8/12 workers, 19 open dirs, avg open 24.5 ms, 2 active walkers, est. 14.0 min, projected overrun +4.0 min)",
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
      "removed 212005 entries in 198.4 s (1069 entries/s, peak 12 opens, peak 31 open dirs, avg open 7.2 ms)",
    );
  });
});
