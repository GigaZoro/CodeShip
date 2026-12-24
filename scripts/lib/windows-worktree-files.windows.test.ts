// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Windows NTFS walker directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import {
  checkWindowsWorktreeFiles,
  removeWindowsDependencyStage,
  WindowsWorktreeInspectionError,
  type WindowsWorktreeProgress,
} from "./windows-worktree-files.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const FILE_ATTRIBUTE_ARCHIVE = 0x20;
const FILE_ATTRIBUTE_TEMPORARY = 0x100;
const FILE_ATTRIBUTE_OFFLINE = 0x1000;

const permitFolder = (namespace: string) =>
  NodePath.join(process.env.LOCALAPPDATA ?? "", "CodeShip", "worktree-walk-permits", namespace);

const uniqueConcurrencyNamespace = (label: string) => {
  const ns = `t3test-${label}-${NodeCrypto.randomBytes(6).toString("hex")}`;
  if (process.env.LOCALAPPDATA) {
    const dir = permitFolder(ns);
    onTestFinished(() => NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined));
  }
  return ns;
};

const holdPermitFiles = (
  namespace: string,
  prefix: "slot" | "walker",
  count: number,
  share: "None" | "Read",
) =>
  spawnWindowsHelper(
    "$dir = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'CodeShip', 'worktree-walk-permits', $env:T3_TEST_NS); [void][IO.Directory]::CreateDirectory($dir); $held = @(); $shareMode = [Enum]::Parse([IO.FileShare], $env:T3_TEST_SHARE); for ($i = 0; $i -lt [int]$env:T3_TEST_COUNT; $i++) { $held += [IO.File]::Open([IO.Path]::Combine($dir, ($env:T3_TEST_PREFIX + '-' + $i + '.lock')), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, $shareMode) }; [Console]::WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); foreach ($h in $held) { $h.Dispose() }",
    {
      T3_TEST_NS: namespace,
      T3_TEST_PREFIX: prefix,
      T3_TEST_COUNT: String(count),
      T3_TEST_SHARE: share,
    },
  );

// A batch oplock makes another process's open of the file wait until its holder exits. It is
// refused while anything else, such as a virus scanner, has the file open.
const OPLOCK_SOURCE = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
public static class Oplock {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr file, uint code, IntPtr input, uint inputSize,
    IntPtr output, uint outputSize, IntPtr returned, IntPtr overlapped);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  public static void Hold(string path) {
    const uint GenericRead = 0x80000000, ShareAll = 7, OpenExisting = 3, Overlapped = 0x40000000;
    const uint RequestBatchOplock = 0x00090008;
    const int IoPending = 997, OplockNotGranted = 300;
    IntPtr overlapped = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NativeOverlapped)));
    Marshal.StructureToPtr(new NativeOverlapped(), overlapped, false);
    while (true) {
      IntPtr file = CreateFileW(path, GenericRead, ShareAll, IntPtr.Zero, OpenExisting, Overlapped, IntPtr.Zero);
      if (file == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
      bool finished = DeviceIoControl(file, RequestBatchOplock, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, overlapped);
      int error = finished ? 0 : Marshal.GetLastWin32Error();
      if (error == IoPending) return;
      if (error != OplockNotGranted) throw new Win32Exception(error);
      CloseHandle(file);
      Thread.Sleep(20);
    }
  }
}`;

const holdOpens = (dir: string) =>
  spawnWindowsHelper(
    "$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition $env:T3_TEST_SOURCE; foreach ($file in [IO.Directory]::GetFiles($env:T3_TEST_DIR)) { [Oplock]::Hold($file) }; [Console]::WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine()",
    { T3_TEST_SOURCE: OPLOCK_SOURCE, T3_TEST_DIR: dir },
  );

async function spawnWindowsHelper(command: string, env: Record<string, string>) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error("SystemRoot is not set");
  const child = NodeChildProcess.spawn(
    NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    },
  );
  onTestFinished(() => {
    child.stdin?.end("release\n");
    child.kill();
  });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Helper exited early (${code}): ${err}`)));
    child.stderr?.on("data", (chunk: Buffer | string) => {
      err += chunk.toString();
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      out += chunk.toString();
      if (out.includes("ready")) resolve();
    });
  });
  return {
    release: () =>
      new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.stdin?.end("release\n");
      }),
  };
}

async function setWindowsFileAttributes(filePath: string, attributes: number) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error("SystemRoot is not set");
  await execFile(
    NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[System.IO.File]::SetAttributes($env:T3_TEST_ATTR_PATH, [System.IO.FileAttributes]([int]$env:T3_TEST_ATTR_VALUE))",
    ],
    {
      windowsHide: true,
      env: {
        ...process.env,
        T3_TEST_ATTR_PATH: filePath,
        T3_TEST_ATTR_VALUE: String(attributes),
      },
    },
  );
}

async function createBranchTree(root: string, branches: number, filesPerBranch: number) {
  await Promise.all(
    Array.from({ length: branches }, async (_, branch) => {
      const dir = NodePath.join(root, `branch-${String(branch).padStart(2, "0")}`, "nested");
      await NodeFSP.mkdir(dir, { recursive: true });
      await Promise.all(
        Array.from({ length: filesPerBranch }, (_, file) =>
          NodeFSP.writeFile(
            NodePath.join(dir, `file-${String(file).padStart(3, "0")}.txt`),
            `b${branch}-f${file}\n`,
          ),
        ),
      );
    }),
  );
}

describe.runIf(isWindowsHost)("Windows worktree file inspection (NTFS)", () => {
  it("accepts Archive | Temporary on pnpm workspace state and names refused attributes and paths", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-attrs-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
    const pkgFile = NodePath.join(root, "node_modules", "pkg", "index.js");
    const stateFile = NodePath.join(root, "node_modules", ".pnpm-workspace-state-v1.json");
    await NodeFSP.mkdir(NodePath.dirname(pkgFile), { recursive: true });
    await NodeFSP.writeFile(pkgFile, "module.exports = 1;\n");
    await NodeFSP.writeFile(stateFile, "{}");

    await setWindowsFileAttributes(stateFile, FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_TEMPORARY);
    await expect(checkWindowsWorktreeFiles(root, { privateStage: true })).resolves.toBeUndefined();
    await expect(
      checkWindowsWorktreeFiles(root, { modules: ["node_modules"], targets: ["node_modules"] }),
    ).resolves.toBeUndefined();

    await setWindowsFileAttributes(stateFile, FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_OFFLINE);
    const expected = {
      check: "unsupported-attributes",
      refusedAttributes: FILE_ATTRIBUTE_OFFLINE,
      entryPath: "node_modules/.pnpm-workspace-state-v1.json",
      detail: "unsupported-attributes 0x1000 at node_modules/.pnpm-workspace-state-v1.json",
      message:
        "Windows worktree inspection failed (unsupported-attributes 0x1000 at node_modules/.pnpm-workspace-state-v1.json)",
    };
    const stageError = await checkWindowsWorktreeFiles(root, { privateStage: true }).catch(
      (error: unknown) => error,
    );
    expect(stageError).toBeInstanceOf(WindowsWorktreeInspectionError);
    expect(stageError).toMatchObject(expected);

    const modulesError = await checkWindowsWorktreeFiles(root, {
      modules: ["node_modules"],
      targets: ["node_modules"],
    }).catch((error: unknown) => error);
    expect(modulesError).toBeInstanceOf(WindowsWorktreeInspectionError);
    expect(modulesError).toMatchObject(expected);
  });

  it("names the parent when a junction prevents opening the root", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-parent-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
    const parent = NodePath.join(root, "parent");
    const link = NodePath.join(root, "link");
    await NodeFSP.mkdir(NodePath.join(parent, "child"), { recursive: true });
    await NodeFSP.symlink(parent, link, "junction");

    await expect(checkWindowsWorktreeFiles(NodePath.join(link, "child"))).rejects.toMatchObject({
      check: "reparse-parent",
      entryPath: "..",
      detail: "reparse-parent at ..",
    });
  });

  it("names the relative path for non-attribute walker refusals", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-stream-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
    const pkgFile = NodePath.join(root, "node_modules", "пакет", "index.js");
    await NodeFSP.mkdir(NodePath.dirname(pkgFile), { recursive: true });
    await NodeFSP.writeFile(pkgFile, "module.exports = 1;\n");
    await NodeFSP.writeFile(`${pkgFile}:private`, "owner-data");

    const error = await checkWindowsWorktreeFiles(root, { privateStage: true }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(WindowsWorktreeInspectionError);
    expect(error).toMatchObject({
      check: "private-stream",
      entryPath: "node_modules/пакет/index.js",
      detail: "private-stream at node_modules/пакет/index.js",
      message: "Windows worktree inspection failed (private-stream at node_modules/пакет/index.js)",
    });
  });

  it.each<{
    name: string;
    walk: (
      dir: string,
      options: Parameters<typeof checkWindowsWorktreeFiles>[1],
    ) => Promise<unknown>;
  }>([
    {
      name: "inspection",
      walk: (dir, options) => checkWindowsWorktreeFiles(dir, { ...options, privateStage: true }),
    },
    {
      name: "removal",
      walk: async (dir, options) => {
        const stat = await NodeFSP.lstat(dir, { bigint: true });
        return removeWindowsDependencyStage(dir, stat.ino, stat.mtimeNs + 60_000_000_000n, {
          ...options,
          expectedVolumeSerial: stat.dev,
        });
      },
    },
  ])("opens files in parallel during $name", async ({ walk }) => {
    const parallelOpens = 4;
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-open-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = NodePath.join(await NodeFSP.realpath(temp), "root");
    await NodeFSP.mkdir(root);
    await Promise.all(
      Array.from({ length: parallelOpens }, (_, index) =>
        NodeFSP.writeFile(NodePath.join(root, `held-${index}.txt`), "held"),
      ),
    );

    // Every open waits until the walk itself reports them all in flight, so a slow machine only
    // takes longer, and a walk that opens one file at a time ends with scan-timeout.
    const holder = await holdOpens(root);
    let released: Promise<void> | undefined;
    await walk(root, {
      hostConcurrencyNamespace: uniqueConcurrencyNamespace("open"),
      progressIntervalMs: 10,
      scanTimeoutMs: 120_000,
      onProgress: (event) => {
        if (event.peakInFlight >= parallelOpens) released ??= holder.release();
      },
    });
    expect(released).toBeDefined();
    await released;
  });

  it("reports progress and entries/s, and picks deterministic earliest refusal", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-par-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
    const ns = uniqueConcurrencyNamespace("par");
    await Promise.all(
      Array.from({ length: 48 }, (_, index) =>
        NodeFSP.writeFile(
          NodePath.join(root, `root-${String(index).padStart(2, "0")}.txt`),
          `root-${index}\n`,
        ),
      ),
    );
    await createBranchTree(root, 24, 35);

    const events: WindowsWorktreeProgress[] = [];
    await expect(
      checkWindowsWorktreeFiles(root, {
        privateStage: true,
        hostConcurrencyNamespace: ns,
        progressIntervalMs: 10,
        expectedEntries: 950,
        onProgress: (event) => events.push(event),
      }),
    ).resolves.toBeUndefined();

    const done = events.find((event) => event.type === "done");
    expect(done).toBeDefined();
    expect(done!.entries).toBe(1 + 48 + 24 * (2 + 35));
    expect(done!.rate).toBeGreaterThan(0);
    expect(done!.openDirs).toBe(0);

    // Plant both a deep earlier refusal and a shallow later refusal; every concurrency level must
    // report the lexicographically earliest refusal rather than whichever worker finished first.
    const deepEarlier = NodePath.join(root, "branch-01", "nested", "file-020.txt");
    const shallowLater = NodePath.join(root, "branch-15", "shallow.txt");
    await NodeFSP.writeFile(`${deepEarlier}:private`, "deep-refusal");
    await NodeFSP.writeFile(shallowLater, "shallow\n");
    await NodeFSP.writeFile(`${shallowLater}:private`, "shallow-refusal");

    for (const maxWorkers of [1, 4, 12]) {
      const error = await checkWindowsWorktreeFiles(root, {
        privateStage: true,
        maxWorkers,
        hostConcurrencyNamespace: ns,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WindowsWorktreeInspectionError);
      expect(error).toMatchObject({
        check: "private-stream",
        entryPath: "branch-01/nested/file-020.txt",
      });
    }

    // Mixed enumeration + entry refusal in one directory: a later ambiguous filename must not
    // discard an earlier entry's private-stream refusal in the same batch.
    const mixedRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "windows-worktree-mix-"),
    );
    const mixedReal = await NodeFSP.realpath(mixedRoot);
    const ambiguousFile = `\\\\?\\${mixedReal}\\z.txt `;
    onTestFinished(async () => {
      await NodeFSP.unlink(ambiguousFile).catch(() => undefined);
      await NodeFSP.rm(mixedRoot, { recursive: true, force: true });
    });
    const earlierFile = NodePath.join(mixedReal, "a.txt");
    await NodeFSP.writeFile(earlierFile, "ok\n");
    await NodeFSP.writeFile(`${earlierFile}:private`, "earlier-refusal");
    await NodeFSP.writeFile(ambiguousFile, "trailing-space\n");

    for (const maxWorkers of [1, 12]) {
      await expect(
        checkWindowsWorktreeFiles(mixedReal, {
          privateStage: true,
          maxWorkers,
          hostConcurrencyNamespace: ns,
        }),
      ).rejects.toMatchObject({
        check: "private-stream",
        entryPath: "a.txt",
      });
    }
    await NodeFSP.unlink(earlierFile);
    await expect(
      checkWindowsWorktreeFiles(mixedReal, {
        privateStage: true,
        maxWorkers: 4,
        hostConcurrencyNamespace: ns,
      }),
    ).rejects.toMatchObject({
      check: "ambiguous-entry-name",
      entryPath: "z.txt ",
    });

    // Depth-limit refusals remain path-local in inspect mode: at depth 127, directory `a` must
    // beat leaf `z` even though leaves are queued before subdirectories.
    const deepRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-dep-"));
    const deepReal = await NodeFSP.realpath(deepRoot);
    const deepPrefix = `\\\\?\\${deepReal}`;
    const deepParent = `${deepPrefix}\\${Array.from({ length: 127 }, () => "d").join("\\")}`;
    onTestFinished(() => NodeFSP.rm(deepPrefix, { recursive: true, force: true }));
    await NodeFSP.mkdir(`${deepParent}\\a`, { recursive: true });
    await NodeFSP.writeFile(`${deepParent}\\z`, "leaf\n");
    const expectedDeepPath = `${"d/".repeat(127)}a`;
    for (const maxWorkers of [1, 4]) {
      await expect(
        checkWindowsWorktreeFiles(deepReal, {
          privateStage: true,
          maxWorkers,
          hostConcurrencyNamespace: ns,
        }),
      ).rejects.toMatchObject({
        check: "inspection-limit",
        entryPath: expectedDeepPath,
      });
    }
  });

  it("enforces cross-session worker permits including empty roots, fails closed on bad permit storage, and clamps on presence overflow", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-cap-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
    await createBranchTree(root, 12, 30);

    const capNs = uniqueConcurrencyNamespace("cap");
    const permitHolder = await holdPermitFiles(capNs, "slot", 4, "None");

    const eventsA: WindowsWorktreeProgress[] = [];
    const eventsB: WindowsWorktreeProgress[] = [];
    await Promise.all([
      checkWindowsWorktreeFiles(root, {
        privateStage: true,
        maxWorkers: 6,
        hostWorkerCap: 6,
        hostConcurrencyNamespace: capNs,
        onProgress: (event) => eventsA.push(event),
      }),
      checkWindowsWorktreeFiles(root, {
        privateStage: true,
        maxWorkers: 6,
        hostWorkerCap: 6,
        hostConcurrencyNamespace: capNs,
        onProgress: (event) => eventsB.push(event),
      }),
    ]);
    await permitHolder.release();

    const doneA = eventsA.find((event) => event.type === "done");
    const doneB = eventsB.find((event) => event.type === "done");
    expect(doneA).toBeDefined();
    expect(doneB).toBeDefined();
    expect(doneA!.peakInFlight).toBeLessThanOrEqual(2);
    expect(doneB!.peakInFlight).toBeLessThanOrEqual(2);

    // When all permits are occupied, even an empty-stage removal waits instead of bypassing permits.
    const fullNs = uniqueConcurrencyNamespace("full");
    const emptyStage = NodePath.join(root, "empty-stage");
    await NodeFSP.mkdir(emptyStage, { recursive: true });
    const emptyStat = await NodeFSP.lstat(emptyStage, { bigint: true });
    const emptyFinishedNs = emptyStat.mtimeNs + 60_000_000_000n;
    const allPermitsHolder = await holdPermitFiles(fullNs, "slot", 4, "None");
    await expect(
      removeWindowsDependencyStage(emptyStage, emptyStat.ino, emptyFinishedNs, {
        expectedVolumeSerial: emptyStat.dev,
        hostWorkerCap: 4,
        hostConcurrencyNamespace: fullNs,
        scanTimeoutMs: 1_500,
      }),
    ).rejects.toMatchObject({ name: "TimeoutError", check: "scan-timeout" });
    expect(NodeFS.existsSync(emptyStage)).toBe(true);
    await allPermitsHolder.release();

    // Unavailable/redirected permit storage fails closed with concurrency-permit before touching root.
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const badNs = uniqueConcurrencyNamespace("bad");
      const permitPool = NodePath.join(localAppData, "CodeShip", "worktree-walk-permits");
      const badPermitDir = NodePath.join(permitPool, badNs);
      const redirectTarget = NodePath.join(root, "permit-target");
      await NodeFSP.mkdir(permitPool, { recursive: true });
      await NodeFSP.mkdir(redirectTarget, { recursive: true });
      await NodeFSP.symlink(redirectTarget, badPermitDir, "junction");
      await expect(
        checkWindowsWorktreeFiles(emptyStage, {
          privateStage: true,
          hostConcurrencyNamespace: badNs,
        }),
      ).rejects.toMatchObject({ check: "concurrency-permit" });
      await expect(
        removeWindowsDependencyStage(emptyStage, emptyStat.ino, emptyFinishedNs, {
          expectedVolumeSerial: emptyStat.dev,
          hostConcurrencyNamespace: badNs,
        }),
      ).rejects.toMatchObject({ check: "concurrency-permit" });
      expect(NodeFS.existsSync(emptyStage)).toBe(true);
      expect(NodeFS.readdirSync(redirectTarget)).toEqual([]);
    }

    await expect(
      removeWindowsDependencyStage(emptyStage, emptyStat.ino, emptyFinishedNs, {
        expectedVolumeSerial: emptyStat.dev,
        hostWorkerCap: 4,
        hostConcurrencyNamespace: fullNs,
      }),
    ).resolves.toBeUndefined();
    expect(NodeFS.existsSync(emptyStage)).toBe(false);

    const overflowNs = uniqueConcurrencyNamespace("ovf");
    const presenceHolder = await holdPermitFiles(overflowNs, "walker", 16, "Read");
    const overflowEvents: WindowsWorktreeProgress[] = [];
    await expect(
      checkWindowsWorktreeFiles(root, {
        privateStage: true,
        maxWorkers: 6,
        hostWorkerCap: 6,
        hostConcurrencyNamespace: overflowNs,
        onProgress: (event) => overflowEvents.push(event),
      }),
    ).resolves.toBeUndefined();
    await presenceHolder.release();

    const doneOverflow = overflowEvents.find((event) => event.type === "done");
    expect(doneOverflow).toBeDefined();
    expect(doneOverflow!.workers).toBe(1);
    expect(doneOverflow!.peakInFlight).toBeLessThanOrEqual(1);
  });

  it.runIf(process.env.LOCALAPPDATA)("pins the permit folder until the walk ends", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-pin-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
    const namespace = uniqueConcurrencyNamespace("pin");
    const permitDir = permitFolder(namespace);
    const movedDir = permitFolder(uniqueConcurrencyNamespace("pin-moved"));

    // The only worker slot is taken, so the walk holds its folders open until the slot is released.
    const slotHolder = await holdPermitFiles(namespace, "slot", 1, "None");
    const waiting = Promise.withResolvers<WindowsWorktreeProgress>();
    const walk = checkWindowsWorktreeFiles(root, {
      hostWorkerCap: 1,
      hostConcurrencyNamespace: namespace,
      progressIntervalMs: 1,
      onProgress: (event) => waiting.resolve(event),
    });
    walk.then(() => waiting.reject(new Error("The walk ended without waiting")), waiting.reject);
    await expect(waiting.promise).resolves.toMatchObject({ type: "progress", entries: 0 });

    // Windows reports EPERM when only files inside the folder are open, and EBUSY when the
    // folder itself is held without delete sharing.
    await expect(NodeFSP.rename(permitDir, movedDir)).rejects.toMatchObject({ code: "EBUSY" });

    await slotHolder.release();
    await expect(walk).resolves.toBeUndefined();
    await expect(NodeFSP.rename(permitDir, movedDir)).resolves.toBeUndefined();
  });

  it("holds ancestor directories and root parent without delete sharing during the walk", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-bind-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const base = await NodeFSP.realpath(temp);
    const parent = NodePath.join(base, "parent");
    const root = NodePath.join(parent, "root");
    const ancestor = NodePath.join(root, "ancestor");
    const outside = NodePath.join(base, "outside");
    await NodeFSP.mkdir(outside, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(outside, "marker.txt"), "outside");
    await createBranchTree(ancestor, 25, 80);

    let renameChecks = 0;
    let ancestorRenameError: unknown;
    let parentRenameError: unknown;

    await expect(
      checkWindowsWorktreeFiles(root, {
        privateStage: true,
        maxWorkers: 1,
        progressIntervalMs: 1,
        onProgress: (event) => {
          if (event.type !== "progress" || renameChecks > 0 || event.entries < 5) return;
          renameChecks += 1;
          try {
            NodeFS.renameSync(ancestor, NodePath.join(root, "ancestor-moved"));
          } catch (error) {
            ancestorRenameError = error;
          }
          try {
            NodeFS.renameSync(parent, NodePath.join(base, "parent-moved"));
          } catch (error) {
            parentRenameError = error;
          }
        },
      }),
    ).resolves.toBeUndefined();

    expect(renameChecks).toBe(1);
    expect(ancestorRenameError).toBeInstanceOf(Error);
    expect(parentRenameError).toBeInstanceOf(Error);
    expect(NodeFS.existsSync(ancestor)).toBe(true);
    expect(NodeFS.existsSync(parent)).toBe(true);

    // Replacing a directory with a junction fails closed on subsequent non-stage inspection.
    const movedAway = NodePath.join(base, "ancestor-parked");
    await NodeFSP.rename(ancestor, movedAway);
    await NodeFSP.symlink(outside, ancestor, "junction");
    await expect(checkWindowsWorktreeFiles(root)).rejects.toMatchObject({
      check: "reparse-point",
      entryPath: "ancestor",
    });
  });

  it("removes a multi-level stage with overlapping hardlinks and junctions in parallel post-order and validates stage identity", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-rm-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const base = await NodeFSP.realpath(temp);
    const ns = uniqueConcurrencyNamespace("rm");
    const outside = NodePath.join(base, "outside");
    const sentinel = NodePath.join(outside, "keep.txt");
    await NodeFSP.mkdir(outside, { recursive: true });
    await NodeFSP.writeFile(sentinel, "keep");

    const stage = NodePath.join(base, "stage");
    await NodeFSP.mkdir(stage, { recursive: true });
    await Promise.all(
      Array.from({ length: 32 }, (_, index) =>
        NodeFSP.writeFile(
          NodePath.join(stage, `top-${String(index).padStart(2, "0")}.txt`),
          `top-${index}\n`,
        ),
      ),
    );
    await createBranchTree(stage, 16, 25);
    const linkedSource = NodePath.join(stage, "branch-00", "nested", "file-000.txt");
    const hardlinkAlias = NodePath.join(stage, "branch-01", "nested", "hardlink-alias.txt");
    await NodeFSP.link(linkedSource, hardlinkAlias);
    await NodeFSP.chmod(linkedSource, 0o444);
    await NodeFSP.symlink(outside, NodePath.join(stage, "outside-junction"), "junction");

    const stageStat = await NodeFSP.lstat(stage, { bigint: true });
    const aliasStat = await NodeFSP.lstat(hardlinkAlias, { bigint: true });
    const finishedNs =
      (stageStat.mtimeNs > aliasStat.mtimeNs ? stageStat.mtimeNs : aliasStat.mtimeNs) +
      60_000_000_000n;

    await expect(
      removeWindowsDependencyStage(stage, stageStat.ino, finishedNs, {
        expectedVolumeSerial: stageStat.dev ^ 1n,
        hostConcurrencyNamespace: ns,
      }),
    ).rejects.toMatchObject({ check: "stage-changed" });
    expect(NodeFS.existsSync(stage)).toBe(true);

    await expect(
      removeWindowsDependencyStage(stage, stageStat.ino, 922337203685477580700n, {
        expectedVolumeSerial: stageStat.dev,
        hostConcurrencyNamespace: ns,
      }),
    ).rejects.toMatchObject({ check: "stage-time" });
    expect(NodeFS.existsSync(stage)).toBe(true);

    // External delete-sharing controls: both a 1-link file and a 2-link hardlink held without
    // FileShare.Delete must still refuse removal with open-entry/32 under parallel workers.
    const lockedStage = NodePath.join(base, "locked-stage");
    const lockedTarget = NodePath.join(lockedStage, "held.txt");
    await NodeFSP.mkdir(lockedStage, { recursive: true });
    await NodeFSP.writeFile(lockedTarget, "held");
    const lockedStat = await NodeFSP.lstat(lockedStage, { bigint: true });
    const lockedFinishedNs = lockedStat.mtimeNs + 60_000_000_000n;
    const lockCommand =
      "$fs = [System.IO.File]::Open($env:T3_TEST_LOCK_PATH, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite); [Console]::WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $fs.Dispose()";
    const singleLocker = await spawnWindowsHelper(lockCommand, { T3_TEST_LOCK_PATH: lockedTarget });
    await expect(
      removeWindowsDependencyStage(lockedStage, lockedStat.ino, lockedFinishedNs, {
        expectedVolumeSerial: lockedStat.dev,
        maxWorkers: 8,
        hostConcurrencyNamespace: ns,
      }),
    ).rejects.toMatchObject({ check: "open-entry/32", entryPath: "held.txt" });
    await singleLocker.release();
    await expect(
      removeWindowsDependencyStage(lockedStage, lockedStat.ino, lockedFinishedNs, {
        expectedVolumeSerial: lockedStat.dev,
        hostConcurrencyNamespace: ns,
      }),
    ).resolves.toBeUndefined();
    expect(NodeFS.existsSync(lockedStage)).toBe(false);

    const lockedHardlinkStage = NodePath.join(base, "locked-hardlink-stage");
    const outsideAnchor = NodePath.join(outside, "hardlink-anchor.txt");
    const insideHardlink = NodePath.join(lockedHardlinkStage, "inside-alias.txt");
    await NodeFSP.mkdir(lockedHardlinkStage, { recursive: true });
    await NodeFSP.writeFile(outsideAnchor, "anchor");
    await NodeFSP.link(outsideAnchor, insideHardlink);
    const hlLockStat = await NodeFSP.lstat(lockedHardlinkStage, { bigint: true });
    const hlLockFinishedNs = hlLockStat.mtimeNs + 60_000_000_000n;
    const hardlinkLocker = await spawnWindowsHelper(lockCommand, {
      T3_TEST_LOCK_PATH: insideHardlink,
    });
    await expect(
      removeWindowsDependencyStage(lockedHardlinkStage, hlLockStat.ino, hlLockFinishedNs, {
        expectedVolumeSerial: hlLockStat.dev,
        maxWorkers: 8,
        hostConcurrencyNamespace: ns,
      }),
    ).rejects.toMatchObject({ check: "open-entry/32", entryPath: "inside-alias.txt" });
    await hardlinkLocker.release();
    await expect(
      removeWindowsDependencyStage(lockedHardlinkStage, hlLockStat.ino, hlLockFinishedNs, {
        expectedVolumeSerial: hlLockStat.dev,
        maxWorkers: 8,
        hostConcurrencyNamespace: ns,
      }),
    ).resolves.toBeUndefined();
    expect(NodeFS.existsSync(lockedHardlinkStage)).toBe(false);
    expect(await NodeFSP.readFile(outsideAnchor, "utf8")).toBe("anchor");

    // Dense overlapping hardlink stage: 16 sibling directories link the same 48 external files in
    // identical order so parallel workers contend on aliases while external anchors stay intact.
    const denseAnchors = NodePath.join(outside, "dense-anchors");
    const denseStage = NodePath.join(base, "dense-hardlink-stage");
    await NodeFSP.mkdir(denseAnchors, { recursive: true });
    await NodeFSP.mkdir(denseStage, { recursive: true });
    const anchorPaths = await Promise.all(
      Array.from({ length: 48 }, async (_, index) => {
        const file = NodePath.join(denseAnchors, `shared-${String(index).padStart(2, "0")}.txt`);
        await NodeFSP.writeFile(file, `shared-${index}`);
        return file;
      }),
    );
    await Promise.all(
      Array.from({ length: 16 }, async (_, dirIndex) => {
        const dir = NodePath.join(denseStage, `hl-${String(dirIndex).padStart(2, "0")}`);
        await NodeFSP.mkdir(dir, { recursive: true });
        await Promise.all(
          anchorPaths.map((anchor, fileIndex) =>
            NodeFSP.link(
              anchor,
              NodePath.join(dir, `alias-${String(fileIndex).padStart(2, "0")}.txt`),
            ),
          ),
        );
      }),
    );
    const denseStat = await NodeFSP.lstat(denseStage, { bigint: true });
    const denseFinishedNs = denseStat.mtimeNs + 60_000_000_000n;
    await expect(
      removeWindowsDependencyStage(denseStage, denseStat.ino, denseFinishedNs, {
        expectedVolumeSerial: denseStat.dev,
        maxWorkers: 12,
        hostConcurrencyNamespace: ns,
      }),
    ).resolves.toBeUndefined();
    expect(NodeFS.existsSync(denseStage)).toBe(false);
    expect(await NodeFSP.readFile(anchorPaths[0]!, "utf8")).toBe("shared-0");
    expect(await NodeFSP.readFile(anchorPaths[47]!, "utf8")).toBe("shared-47");

    const events: WindowsWorktreeProgress[] = [];
    await expect(
      removeWindowsDependencyStage(stage, stageStat.ino, finishedNs, {
        expectedVolumeSerial: stageStat.dev,
        hostConcurrencyNamespace: ns,
        onProgress: (event) => events.push(event),
      }),
    ).resolves.toBeUndefined();

    expect(NodeFS.existsSync(stage)).toBe(false);
    expect(await NodeFSP.readFile(sentinel, "utf8")).toBe("keep");
    const done = events.find((event) => event.type === "done");
    expect(done).toBeDefined();
    expect(done!.entries).toBe(1 + 32 + 16 * (2 + 25) + 2);
    expect(done!.rate).toBeGreaterThan(0);
  });

  it("refuses an inherited write ACE from a foreign folder that parent does not grant", async () => {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot) throw new Error("SystemRoot is not set");
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-acl-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const base = await NodeFSP.realpath(temp);
    const publicDir = NodePath.join(base, "public");
    const restrictedParent = NodePath.join(base, "restricted");
    const root = NodePath.join(restrictedParent, "worktree");
    await NodeFSP.mkdir(publicDir, { recursive: true });
    await NodeFSP.mkdir(root, { recursive: true });

    const icacls = NodePath.join(systemRoot, "System32", "icacls.exe");
    await execFile(icacls, [publicDir, "/grant", "*S-1-1-0:(OI)(CI)F"], { windowsHide: true });
    const movedSource = NodePath.join(publicDir, "foreign.txt");
    await NodeFSP.writeFile(movedSource, "foreign");
    const movedDest = NodePath.join(root, "foreign.txt");
    await NodeFSP.rename(movedSource, movedDest);

    await expect(checkWindowsWorktreeFiles(root, { privateStage: true })).rejects.toMatchObject({
      check: "explicit-ace",
      entryPath: "foreign.txt",
    });
  });
});
