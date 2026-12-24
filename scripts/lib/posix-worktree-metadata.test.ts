// @effect-diagnostics nodeBuiltinImport:off -- The metadata inspector runs before dependencies are installed.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isDarwinHost, isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { inspectPosixMetadata } from "./posix-worktree-metadata.ts";
import { setupCheck } from "./worktree-setup-progress.ts";
import { matchesSetupFiles, sealSetupTrees } from "./worktree-setup-proof.ts";

const inspector = vi.hoisted(() => ({
  timesOut: false,
  beforeTimeout: () => {},
  limitMs: undefined as number | undefined,
  /** Python that runs before the inspector, in its process. */
  prelude: "",
}));

// The inspector's own limit is 3 minutes; this gives its caller the error Node reports when the
// limit kills the inspector.
vi.mock("node:child_process", async (importOriginal) => {
  const NodeUtil = await import("node:util");
  const actual = await importOriginal<typeof import("node:child_process")>();
  const run = NodeUtil.promisify(actual.execFile);
  const execFile = Object.assign(
    (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args),
    {
      [NodeUtil.promisify.custom]: (...[file, args, options]: Parameters<typeof run>) =>
        inspector.timesOut && file === "/usr/bin/python3"
          ? (inspector.beforeTimeout(),
            Promise.reject(
              Object.assign(new Error("Command failed: /usr/bin/python3"), {
                killed: true,
                signal: "SIGTERM",
              }),
            ))
          : run(
              file,
              args?.map((arg, index) => (args[index - 1] === "-c" ? inspector.prelude + arg : arg)),
              inspector.limitMs === undefined
                ? options
                : { ...options, timeout: inspector.limitMs },
            ),
    },
  );
  return { ...actual, execFile };
});

afterEach(() => {
  inspector.timesOut = false;
  inspector.beforeTimeout = () => {};
  inspector.limitMs = undefined;
  inspector.prelude = "";
});

const temporaryFolder = async (prefix: string) => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix)),
  );
  onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  // On macOS a new file takes its folder's group, and /private/tmp gives one that this account is
  // not in: a file there silently loses its setgid bit.
  if (isDarwinHost) await NodeFSP.chown(root, -1, NodeOS.userInfo().gid);
  return root;
};

/** Two ordinary files and an empty backup folder beside them. */
const filesToSave = async () => {
  const root = await temporaryFolder("file-inspection-");
  const saved = NodePath.join(root, "saved");
  await NodeFSP.mkdir(saved);
  for (const name of ["first", "second"]) await NodeFSP.writeFile(NodePath.join(root, name), name);
  const signal = AbortSignal.timeout(30_000);
  return {
    file: NodePath.join(root, "second"),
    copied: NodePath.join(saved, "second"),
    copy: () => inspectPosixMetadata(root, { files: ["second"], copyTo: saved }, signal),
    check: () => inspectPosixMetadata(root, { files: ["first", "second"] }, signal),
  };
};

it.skipIf(!isLinuxHost)("says that a program still has a file open for writing", async () => {
  const { file, copy, check } = await filesToSave();
  const writer = await NodeFSP.open(file, "r+");
  onTestFinished(() => writer.close());
  const refusal = {
    safeReason: "open for writing in another program",
    entryPath: "second",
    onSavedCopy: false,
  };

  for (const inspection of [copy, check]) {
    const error = await inspection().catch((cause: unknown) => cause);
    expect(error).toMatchObject(refusal);
    expect(error).not.toHaveProperty("clearing");
  }
});

it.skipIf(isWindowsHost)("says which permission bits a copy cannot keep", async () => {
  const { file, copy } = await filesToSave();
  await NodeFSP.chmod(file, 0o2644);

  await expect(copy()).rejects.toMatchObject({
    safeReason: "setuid, setgid or sticky bit",
    clearing: "setuid, setgid and sticky bits",
    entryPath: "second",
    onSavedCopy: false,
  });
});

it.skipIf(isWindowsHost)("blames the saved copy for an error while it is written", async () => {
  const { copied, copy } = await filesToSave();
  await NodeFSP.writeFile(copied, "taken");

  await expect(copy()).rejects.toMatchObject({
    safeReason: "EEXIST: File exists",
    code: "EEXIST",
    entryPath: "second",
    onSavedCopy: true,
  });
  expect(await NodeFSP.readFile(copied, "utf8")).toBe("taken");
});

const stopAgainOnRemoval = `
import os, signal
def stopped_again(*args, unlink=os.unlink, **options):
    os.kill(os.getpid(), signal.SIGTERM)
    unlink(*args, **options)
os.unlink = stopped_again
`;
const interruptOnFirstWrite = `
import os, signal
def interrupted(*args, lseek=os.lseek):
    os.lseek = lseek
    os.kill(os.getpid(), signal.SIGINT)
    return lseek(*args)
os.lseek = interrupted
`;

it.skipIf(isWindowsHost).each([
  { stops: "once", prelude: "" },
  { stops: "again while it removes the part", prelude: stopAgainOnRemoval },
  {
    stops: "after Ctrl-C, while it removes the part",
    prelude: interruptOnFirstWrite + stopAgainOnRemoval,
  },
])("removes the part of a copy that its time limit stops $stops", async ({ prelude }) => {
  const { file, copied, copy } = await filesToSave();
  // Sparse, so that it takes no space here and far longer than the limit to read.
  await NodeFSP.truncate(file, 1024 ** 4);
  inspector.limitMs = 1_000;
  inspector.prelude = prelude;

  await expect(copy()).rejects.toMatchObject({ name: "TimeoutError" });
  await expect(NodeFSP.lstat(copied)).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(isWindowsHost)("does not blame the inspector for a checkout that is gone", async () => {
  const { copied } = await filesToSave();

  const error = await inspectPosixMetadata(
    copied,
    { files: ["second"] },
    AbortSignal.timeout(30_000),
  ).catch((cause: unknown) => cause);

  expect(error).toMatchObject({
    safeReason: "ENOENT: POSIX metadata inspector could not start in the checkout directory",
  });
  expect(error).not.toHaveProperty("tool");
});

const installedDependencies = async (prefix: string) => {
  const root = await temporaryFolder(prefix);
  await NodeFSP.mkdir(NodePath.join(root, "node_modules/package"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(root, "node_modules/package/index.js"), "");
  return root;
};

it.skipIf(isWindowsHost)(
  "reports a dependency check whose metadata inspection timed out instead of changed files",
  async () => {
    const root = await installedDependencies("setup-inspection-timeout-");
    const signal = AbortSignal.timeout(30_000);
    const proof = {
      root,
      checkout: "v2/2/3/4/5/6",
      head: "a".repeat(40),
      links: [],
      marker: "3fde450a-8182-405c-aab1-551634a00013\n",
      ...(await sealSetupTrees(root, ["node_modules"], signal)),
    };
    expect(await matchesSetupFiles(proof, root, signal)).toBe(true);

    inspector.timesOut = true;
    const checked = setupCheck("Checking the installed dependencies", (stepSignal) =>
      matchesSetupFiles(proof, root, stepSignal),
    );

    await expect(checked).rejects.toThrow("POSIX metadata inspection timed out");
  },
);

it.skipIf(isWindowsHost)(
  "seals installed dependencies without POSIX metadata when its inspection times out",
  async () => {
    const root = await installedDependencies("setup-seal-timeout-");
    inspector.timesOut = true;

    const sealed = await sealSetupTrees(root, ["node_modules"], AbortSignal.timeout(30_000));

    expect({ modules: Object.keys(sealed.modules), metadata: sealed.posixMetadataV1 }).toEqual({
      modules: ["node_modules"],
      metadata: undefined,
    });
  },
);

it.skipIf(isWindowsHost)("fails a seal whose own time limit ended its inspection", async () => {
  const root = await installedDependencies("setup-seal-stopped-");
  const seal = new AbortController();
  inspector.timesOut = true;
  inspector.beforeTimeout = () =>
    seal.abort(new DOMException("The seal ran out of time.", "TimeoutError"));

  const sealed = sealSetupTrees(root, ["node_modules"], seal.signal);

  await expect(sealed).rejects.toThrow("The seal ran out of time.");
});
