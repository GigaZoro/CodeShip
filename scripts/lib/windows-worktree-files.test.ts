// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Node subprocess protocol.
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { checkWindowsWorktreeFiles } from "./windows-worktree-files.ts";

vi.mock("node:os", () => ({ platform: () => "win32" }));
vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const root = String.raw`C:\worktree`;
const scanTimeoutMs = 15_000;

function launchInspector() {
  vi.useFakeTimers();
  vi.stubEnv("SystemRoot", String.raw`C:\Windows`);

  const stdout = new NodeStream.PassThrough();
  const stdin = new NodeStream.PassThrough();
  const sendInput = vi.spyOn(stdin, "end");
  const kill = vi.fn();
  let exit!: (error: Error | null, output: string) => void;
  vi.mocked(NodeChildProcess.execFile).mockImplementation((_file, _args, _options, callback) => {
    exit = (error, output) => callback?.(error, output, "");
    return { stdin, stdout, kill } as unknown as NodeChildProcess.ChildProcess;
  });
  const result = checkWindowsWorktreeFiles(root, { scanTimeoutMs });
  return { stdout, sendInput, kill, result, exit: (output: string) => exit(null, output) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("Windows worktree inspection", () => {
  it("starts the scan deadline only after PowerShell finishes bootstrapping", async () => {
    const { stdout, sendInput, kill, result, exit } = launchInspector();

    vi.advanceTimersByTime(scanTimeoutMs + 1);
    expect(sendInput).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    stdout.write("rea");
    stdout.write("dy\n");
    expect(sendInput).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(scanTimeoutMs - 1);
    exit("ready\nverified");

    await expect(result).resolves.toBeUndefined();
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
});
