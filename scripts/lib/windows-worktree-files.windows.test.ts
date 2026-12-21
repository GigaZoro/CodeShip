// @effect-diagnostics nodeBuiltinImport:off -- Exercise the dependency-free Windows NTFS walker directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import {
  checkWindowsWorktreeFiles,
  WindowsWorktreeInspectionError,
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
});
