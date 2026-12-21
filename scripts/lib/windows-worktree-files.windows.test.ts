// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Windows NTFS walker directly.
import * as NodeChildProcess from "node:child_process";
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

  it("runs concurrent opens in parallel, reports progress and entries/s, and fails closed on a deep refusal", async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-par-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const root = await NodeFSP.realpath(temp);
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
        progressIntervalMs: 10,
        expectedEntries: 950,
        onProgress: (event) => events.push(event),
      }),
    ).resolves.toBeUndefined();

    const done = events.find((event) => event.type === "done");
    expect(done).toBeDefined();
    expect(done!.entries).toBe(1 + 48 + 24 * (2 + 35));
    expect(done!.rate).toBeGreaterThan(0);
    expect(done!.peakInFlight).toBeGreaterThanOrEqual(4);
    expect(done!.openDirs).toBe(0);

    const planted = NodePath.join(root, "branch-11", "nested", "file-017.txt");
    await NodeFSP.writeFile(`${planted}:private`, "planted-refusal");

    const error = await checkWindowsWorktreeFiles(root, { privateStage: true }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(WindowsWorktreeInspectionError);
    expect(error).toMatchObject({
      check: "private-stream",
      entryPath: "branch-11/nested/file-017.txt",
    });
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

  it("removes a multi-level stage with hardlinks and junctions in parallel post-order and validates stage identity", async () => {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot) throw new Error("SystemRoot is not set");
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "windows-worktree-rm-"));
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const base = await NodeFSP.realpath(temp);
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
      }),
    ).rejects.toMatchObject({ check: "stage-changed" });
    expect(NodeFS.existsSync(stage)).toBe(true);

    await expect(
      removeWindowsDependencyStage(stage, stageStat.ino, 922337203685477580700n, {
        expectedVolumeSerial: stageStat.dev,
      }),
    ).rejects.toMatchObject({ check: "stage-time" });
    expect(NodeFS.existsSync(stage)).toBe(true);

    // Same-name delete-sharing control: holding a file without FileShare.Delete refuses removal.
    const lockedStage = NodePath.join(base, "locked-stage");
    const lockedTarget = NodePath.join(lockedStage, "held.txt");
    await NodeFSP.mkdir(lockedStage, { recursive: true });
    await NodeFSP.writeFile(lockedTarget, "held");
    const lockedStat = await NodeFSP.lstat(lockedStage, { bigint: true });
    const lockedFinishedNs = lockedStat.mtimeNs + 60_000_000_000n;
    const locker = NodeChildProcess.spawn(
      NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$fs = [System.IO.File]::Open($env:T3_TEST_LOCK_PATH, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite); [Console]::WriteLine('locked'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $fs.Dispose()",
      ],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...process.env, T3_TEST_LOCK_PATH: lockedTarget },
      },
    );
    onTestFinished(() => {
      locker.stdin?.end("release\n");
      locker.kill();
    });
    await new Promise<void>((resolve, reject) => {
      let out = "";
      locker.once("error", reject);
      locker.once("exit", (code) => reject(new Error(`Locker exited early (${code})`)));
      locker.stdout?.on("data", (chunk: Buffer | string) => {
        out += chunk.toString();
        if (out.includes("locked")) resolve();
      });
    });
    await expect(
      removeWindowsDependencyStage(lockedStage, lockedStat.ino, lockedFinishedNs, {
        expectedVolumeSerial: lockedStat.dev,
        maxWorkers: 1,
      }),
    ).rejects.toMatchObject({ check: "open-entry/32", entryPath: "held.txt" });
    await new Promise<void>((resolve) => {
      locker.once("close", () => resolve());
      locker.stdin?.end("release\n");
    });
    await expect(
      removeWindowsDependencyStage(lockedStage, lockedStat.ino, lockedFinishedNs, {
        expectedVolumeSerial: lockedStat.dev,
      }),
    ).resolves.toBeUndefined();
    expect(NodeFS.existsSync(lockedStage)).toBe(false);

    const events: WindowsWorktreeProgress[] = [];
    await expect(
      removeWindowsDependencyStage(stage, stageStat.ino, finishedNs, {
        expectedVolumeSerial: stageStat.dev,
        onProgress: (event) => events.push(event),
      }),
    ).resolves.toBeUndefined();

    expect(NodeFS.existsSync(stage)).toBe(false);
    expect(await NodeFSP.readFile(sentinel, "utf8")).toBe("keep");
    const done = events.find((event) => event.type === "done");
    expect(done).toBeDefined();
    expect(done!.entries).toBe(1 + 32 + 16 * (2 + 25) + 2);
    expect(done!.rate).toBeGreaterThan(0);
    expect(done!.peakInFlight).toBeGreaterThanOrEqual(4);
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
