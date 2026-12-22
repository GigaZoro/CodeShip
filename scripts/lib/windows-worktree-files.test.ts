// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Node subprocess protocol.
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  checkWindowsWorktreeFiles,
  WindowsWorktreeInspectionError,
} from "./windows-worktree-files.ts";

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
  return {
    stdout,
    sendInput,
    kill,
    result,
    exit: (output: string, error: Error | null = null) => exit(error, output),
  };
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

  it("parses structured refusal details with refused attribute bits and relative path", async () => {
    const { stdout, result, exit } = launchInspector();

    stdout.write("ready\n");
    exit(
      `ready\n${JSON.stringify({
        check: "unsupported-attributes",
        bits: 0x1000,
        path: "node_modules/.pnpm-workspace-state-v1.json",
      })}`,
    );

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
    first.exit(`ready\n${JSON.stringify({ check: "reparse-root", path: "." })}`);
    await expect(first.result).rejects.toMatchObject({
      check: "reparse-root",
      entryPath: ".",
      detail: "reparse-root at .",
      message: "Windows worktree inspection failed (reparse-root at .)",
    });

    const second = launchInspector();
    second.stdout.write("ready\n");
    second.exit(
      `ready\n${JSON.stringify({ check: "private-stream", path: 'dir/пакет"\n\x1b[31mname' })}`,
    );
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
    third.exit(`ready\n${JSON.stringify({ check: "open-entry/5", path: longPath })}`);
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
    });
  });

  it("tells an inspection that ran out of time from a PowerShell that failed", async () => {
    const stopped = launchInspector();
    stopped.exit("", Object.assign(new Error("Command failed"), { killed: true }));
    await expect(stopped.result).rejects.toMatchObject({
      name: "TimeoutError",
      check: "scan-timeout",
    });

    const failed = launchInspector();
    failed.exit("", new Error("Command failed"));
    await expect(failed.result).rejects.toMatchObject({ check: "powershell-process" });
  });

  it("rejects malformed or pre-ready refusal payloads as incomplete-result while preserving bootstrap errors", async () => {
    for (const payload of [
      'ready\n{"check":"unsupported-attributes","bits":0,"path":"a"}',
      'ready\n{"check":"unsupported-attributes","path":"a"}',
      'ready\n{"check":"private-stream"}',
      'ready\n{"check":"unsupported-attributes","extra":true}',
      'ready\n{"check":"verified"}',
      "ready\n{not-json}",
      '{"check":"private-stream","path":"a"}',
    ]) {
      const { stdout, result, exit } = launchInspector();
      if (payload.startsWith("ready\n")) stdout.write("ready\n");
      exit(payload);
      await expect(result).rejects.toMatchObject({ check: "incomplete-result" });
    }

    const bootstrap = launchInspector();
    bootstrap.exit("powershell-bootstrap");
    await expect(bootstrap.result).rejects.toMatchObject({
      check: "powershell-bootstrap",
      detail: "powershell-bootstrap",
    });
  });
});
