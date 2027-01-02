// @effect-diagnostics nodeBuiltinImport:off -- Exercises the dependency-free Windows file-holder diagnostic helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { createLineReader } from "@t3tools/shared/testing/lineReader";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  extractWindowsFailurePaths,
  logWindowsFileHolders,
  queryWindowsFileHolders,
  WINDOWS_HOLDER_LOOKUP_TIMEOUT_MS,
  windowsHolderLookupBudgetMs,
} from "./windows-file-holders.ts";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "win32",
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
  };
});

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
        if (NodeFS.existsSync(NodePath.join(tfmDir, "System.Diagnostics.Process.dll"))) {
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

type MockChildProcess = NodeEvents.EventEmitter & {
  stdin: NodeStream.PassThrough;
  stdout: NodeStream.PassThrough;
  stderr: NodeStream.PassThrough;
  kill: ReturnType<typeof vi.fn>;
};

function mockSpawnChild() {
  const child = new NodeEvents.EventEmitter() as MockChildProcess;
  child.stdin = new NodeStream.PassThrough();
  child.stdout = new NodeStream.PassThrough();
  child.stderr = new NodeStream.PassThrough();
  child.kill = vi.fn();

  const stdinChunks: string[] = [];
  child.stdin.on("data", (chunk: Buffer | string) => {
    stdinChunks.push(chunk.toString("utf8"));
  });

  let spawnArgs: Parameters<typeof NodeChildProcess.spawn> | undefined;
  vi.mocked(NodeChildProcess.spawn).mockImplementationOnce((...args) => {
    spawnArgs = args;
    return child as unknown as NodeChildProcess.ChildProcess;
  });

  const readEmbeddedCSharp = () => {
    const joined = stdinChunks.join("");
    const nl = joined.indexOf("\n");
    return nl === -1 ? undefined : Buffer.from(joined.slice(0, nl), "base64").toString("utf8");
  };
  const readPayload = () => {
    const joined = stdinChunks.join("");
    const nl = joined.indexOf("\n");
    return nl === -1 ? undefined : JSON.parse(joined.slice(nl + 1));
  };

  return {
    child,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: child.kill,
    readEmbeddedCSharp,
    readPayload,
    getSpawnArgs: () => spawnArgs,
    close: (code: number | null = 0, signal: NodeJS.Signals | null = null) =>
      child.emit("close", code, signal),
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(NodeChildProcess.spawn).mockReset();
  vi.mocked(NodeChildProcess.spawn).mockImplementation(actual.spawn);
});

describe("extractWindowsFailurePaths", () => {
  it("extracts pnpm import store and target paths across single-line and multi-line miette output", () => {
    const store = String.raw`C:\Users\zoro\AppData\Local\pnpm\store\v10\files\ab\cdef01`;
    const target = String.raw`C:\Users\zoro\.t3\worktrees\CodeShip\cs-1\.t3\setup-stage\repo\node_modules\.pnpm\pkg\settings.d.ts.map`;
    expect(
      extractWindowsFailurePaths(
        `\x1b[31mfailed to import "${store}" to "${target}": The process cannot access the file because it is being used by another process. (os error 32)\x1b[0m`,
      ),
    ).toEqual([store, target]);

    expect(
      extractWindowsFailurePaths(
        [
          "Error: installing dependencies",
          "",
          "Caused by:",
          `    0: failed to import "\\\\?\\${store.replaceAll("\\", "/")}" to "${target}"`,
          "    1: The process cannot access the file because it is being used by another process. (os error 32)",
        ].join("\r\n"),
      ),
    ).toEqual([store, target]);
  });

  it("extracts Node EBUSY paths, deduplicates case-insensitively, and ignores non-busy errors", () => {
    expect(
      extractWindowsFailurePaths(
        `EBUSY: resource busy or locked, rename 'C:\\a\\src.js' -> 'c:\\a\\SRC.JS' and 'C:\\a\\dst.js'`,
      ),
    ).toEqual([String.raw`C:\a\src.js`, String.raw`C:\a\dst.js`]);

    expect(
      extractWindowsFailurePaths(
        `ERR_PNPM_OUTDATED_LOCKFILE: Cannot install with "C:\\repo\\pnpm-lock.yaml"\n    at run (C:\\pnpm.cjs:12:3)`,
      ),
    ).toEqual([]);
  });
});

describe("queryWindowsFileHolders and logWindowsFileHolders", () => {
  it("logs formatted Restart Manager holders, sets PSModulePath cleanly, and handles empty results", async () => {
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    vi.stubEnv("PSMODULEPATH", String.raw`C:\Program Files\PowerShell\7\Modules`);
    const target = String.raw`C:\pnpm-store\files\ab\cdef01`;

    const first = mockSpawnChild();
    const lines: string[] = [];
    const logging = logWindowsFileHolders([target], { write: (text) => lines.push(text) });
    const spawnEnv = (first.getSpawnArgs()?.[2] as NodeChildProcess.SpawnOptions | undefined)?.env;
    expect(spawnEnv).toMatchObject({
      PSModulePath: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\Modules`,
    });
    expect(Object.keys(spawnEnv ?? {}).filter((k) => k.toUpperCase() === "PSMODULEPATH")).toEqual([
      "PSModulePath",
    ]);
    expect(first.readPayload()).toEqual({ paths: [target] });
    first.stdout.end(
      JSON.stringify({
        ok: true,
        results: [
          {
            path: target,
            holders: [
              {
                pid: 4321,
                name: "MsMpEng",
                app: "Antimalware Service Executable",
                service: "WinDefend",
              },
              { pid: 1940, name: "svchost", service: "InventorySvc" },
              { pid: 88 },
            ],
          },
        ],
      }) + "\n",
    );
    first.close(0);
    await logging;
    expect(lines).toEqual([
      `Windows file holder for ${target}: MsMpEng (pid 4321, app "Antimalware Service Executable", service WinDefend), svchost (pid 1940, service InventorySvc), pid 88\n`,
    ]);

    const empty = mockSpawnChild();
    const emptyLines: string[] = [];
    const emptyRun = logWindowsFileHolders([target], { write: (text) => emptyLines.push(text) });
    empty.stdout.end(JSON.stringify({ ok: true, results: [{ path: target, holders: [] }] }) + "\n");
    empty.close(0);
    await emptyRun;
    expect(emptyLines).toEqual([`No Windows process still held ${target} when checked.\n`]);
  });

  it("never throws on timeout, abort, spawn errors, or bad output and kills timed-out or aborted lookups", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const target = String.raw`C:\pnpm-store\files\ab\cdef01`;

    const timedOut = mockSpawnChild();
    const timedOutPromise = queryWindowsFileHolders([target]);
    vi.advanceTimersByTime(WINDOWS_HOLDER_LOOKUP_TIMEOUT_MS);
    await expect(timedOutPromise).resolves.toBeNull();
    expect(timedOut.kill).toHaveBeenCalledOnce();

    const controller = new AbortController();
    const aborted = mockSpawnChild();
    const lines: string[] = [];
    const abortedRun = logWindowsFileHolders([target], {
      signal: controller.signal,
      write: (text) => lines.push(text),
    });
    controller.abort(new Error("Cancelled by SIGTERM."));
    await abortedRun;
    expect(aborted.kill).toHaveBeenCalledOnce();
    expect(lines).toEqual([]);

    expect(windowsHolderLookupBudgetMs(0)).toBe(0);
    expect(windowsHolderLookupBudgetMs(3_999)).toBe(0);
    expect(windowsHolderLookupBudgetMs(8_000)).toBe(2_000);
    expect(windowsHolderLookupBudgetMs(120_000)).toBe(WINDOWS_HOLDER_LOOKUP_TIMEOUT_MS);

    vi.mocked(NodeChildProcess.spawn).mockClear();
    const skippedLines: string[] = [];
    await logWindowsFileHolders([target], {
      timeoutMs: windowsHolderLookupBudgetMs(3_000),
      write: (text) => skippedLines.push(text),
    });
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
    expect(skippedLines).toEqual([]);

    const capped = mockSpawnChild();
    const cappedLines: string[] = [];
    const cappedRun = logWindowsFileHolders([target], {
      timeoutMs: windowsHolderLookupBudgetMs(8_000),
      write: (text) => cappedLines.push(text),
    });
    vi.advanceTimersByTime(2_000);
    await cappedRun;
    expect(capped.kill).toHaveBeenCalledOnce();
    expect(cappedLines).toEqual([`Could not inspect Windows file holder for ${target}.\n`]);

    vi.mocked(NodeChildProcess.spawn).mockImplementationOnce(() => {
      throw new Error("spawn EACCES");
    });
    await expect(queryWindowsFileHolders([target])).resolves.toBeNull();

    const malformed = mockSpawnChild();
    const malformedPromise = queryWindowsFileHolders([target]);
    malformed.stdout.end("{not-json\n");
    malformed.close(0);
    await expect(malformedPromise).resolves.toBeNull();

    const failed = mockSpawnChild();
    const failedPromise = queryWindowsFileHolders([target]);
    failed.close(1);
    await expect(failedPromise).resolves.toBeNull();
  });

  it.runIf(localRoslyn !== null)(
    "compiles the embedded C# 5 Restart Manager helper without warnings",
    async () => {
      const target = String.raw`C:\pnpm-store\files\ab\cdef01`;
      const mock = mockSpawnChild();
      const lookup = queryWindowsFileHolders([target]);
      const source = mock.readEmbeddedCSharp();
      mock.stdout.end(JSON.stringify({ ok: true, results: [] }) + "\n");
      mock.close(0);
      await expect(lookup).resolves.toEqual([]);

      expect(source).toBeTruthy();
      expect(source).not.toContain("${");

      const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-holders-cs-"));
      onTestFinished(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
      const sourceFile = NodePath.join(tempDir, "FileHolders.cs");
      const outDll = NodePath.join(tempDir, "FileHolders.dll");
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

  it.runIf(isWindowsHost)(
    "identifies a real process holding an exclusive Windows file lock",
    async () => {
      const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-rm-live-"));
      onTestFinished(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
      const target = NodePath.join(tempDir, "locked.txt");
      await NodeFSP.writeFile(target, "held");

      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || String.raw`C:\Windows`;
      const holderEnv: NodeJS.ProcessEnv = { T3_RM_FILE: target };
      for (const [key, value] of Object.entries(process.env)) {
        if (key.toUpperCase() === "PSMODULEPATH") continue;
        holderEnv[key] = value;
      }
      holderEnv.PSModulePath = NodePath.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "Modules",
      );
      const holder = actual.spawn(
        NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:T3_RM_FILE,'Open','ReadWrite','None'); [Console]::Out.WriteLine('locked'); [Console]::In.ReadLine() > $null; $f.Dispose()",
        ],
        {
          env: holderEnv,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      onTestFinished(async () => {
        try {
          holder.stdin.end("\n");
        } catch {
          // Process may have already exited.
        }
        await new Promise<void>((resolve) => {
          if (holder.exitCode !== null || holder.signalCode !== null) return resolve();
          holder.once("exit", () => resolve());
          holder.kill();
        });
      });

      const lines = createLineReader(holder.stdout);
      let onError: ((error: Error) => void) | undefined;
      let onExit: (() => void) | undefined;
      const exited = new Promise<never>((_, reject) => {
        onError = reject;
        onExit = () => reject(new Error("Lock holder exited before locking"));
        holder.once("error", onError);
        holder.once("exit", onExit);
      });
      try {
        await Promise.race([
          (async () => {
            while ((await lines.nextLine()) !== "locked") {
              // Wait for the holder process to signal lock acquisition.
            }
          })(),
          exited,
        ]);
      } finally {
        if (onError) holder.off("error", onError);
        if (onExit) holder.off("exit", onExit);
        exited.catch(() => {});
      }

      const results = await queryWindowsFileHolders([target], { timeoutMs: 30_000 });
      expect(results).not.toBeNull();
      const pids = results!.flatMap((entry) => entry.holders.map((entryHolder) => entryHolder.pid));
      expect(pids).toContain(holder.pid);
    },
  );
});
