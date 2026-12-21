// @effect-diagnostics nodeBuiltinImport:off - these fixtures start real processes that hold folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { git, initRepoWithCommit, layerTest, makeTmpDir } from "../vcs/GitVcsDriverCore.testkit.ts";
import {
  failNamingFolderHolders,
  FolderInUseError,
  folderHoldersOf,
  formatFolderHolders,
  inUsePaths,
  parseFolderHolders,
} from "./windowsFolderHolders.ts";

const errno = (code: string, path: string) =>
  Object.assign(new Error(`${code}: resource busy or locked, rmdir '${path}'`), { code, path });

const removalError = (code: string, path: string) =>
  PlatformError.systemError({
    _tag: code === "ENOENT" ? "NotFound" : "Busy",
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: path,
    cause: errno(code, path),
  });

const helperOutput = (lines: string) => Buffer.from(lines, "utf8").toString("base64");

describe("inUsePaths", () => {
  it("finds the in-use entry through a Git error's causes", () => {
    const error = new GitCommandError({
      operation: "test",
      command: "git worktree remove",
      cwd: "C:\\repo",
      detail: "fatal: failed to delete 'C:\\wt'",
      cause: removalError("EBUSY", "C:\\wt\\sub"),
    });
    assert.deepEqual(inUsePaths(error), ["C:\\wt\\sub"]);
  });

  it("treats access denied as in use, since Windows reports a held subfolder that way", () => {
    assert.deepEqual(inUsePaths(errno("EPERM", "C:\\wt")), ["C:\\wt"]);
  });

  it("ignores failures that are not about a folder in use", () => {
    assert.isUndefined(inUsePaths(removalError("ENOENT", "C:\\wt")));
    assert.isUndefined(inUsePaths(new Error("other")));
    assert.isUndefined(inUsePaths("EBUSY"));
  });
});

describe("parseFolderHolders", () => {
  it("reads pid and program lines", () => {
    assert.deepEqual(parseFolderHolders(helperOutput("12\tnode.exe\n3400\tbash.exe\n")), [
      { pid: 12, image: "node.exe" },
      { pid: 3400, image: "bash.exe" },
    ]);
    assert.deepEqual(parseFolderHolders(""), []);
  });

  it("strips control and format characters from program names", () => {
    assert.deepEqual(parseFolderHolders(helperOutput("7\tev\u202eil\u0007.exe\n8\t\n")), [
      { pid: 7, image: "evil.exe" },
      { pid: 8, image: "unknown" },
    ]);
  });

  it("refuses output that is not the helper's", () => {
    assert.isUndefined(parseFolderHolders("Add-Type : compilation failed"));
    assert.isUndefined(parseFolderHolders(helperOutput("node.exe\t12\n")));
    assert.isUndefined(parseFolderHolders(helperOutput("0\tidle\n")));
  });
});

describe("formatFolderHolders", () => {
  it("names a few holders and counts the rest", () => {
    assert.equal(
      formatFolderHolders([{ pid: 12, image: "node.exe" }]),
      "in use by node.exe (pid 12)",
    );
    const many = Array.from({ length: 7 }, (_, index) => ({ pid: index + 1, image: "bash.exe" }));
    assert.match(formatFolderHolders(many), /bash\.exe \(pid 5\) and 2 more$/);
  });
});

it.effect.skipIf(isWindowsHost)("keeps a failure as it was outside Windows, without a lookup", () =>
  Effect.gen(function* () {
    const logged: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      logged.push(message);
    });
    const error = removalError("EBUSY", "/tmp/wt");

    const result = yield* Effect.fail(error).pipe(
      Effect.catch(failNamingFolderHolders("/tmp/wt")),
      Effect.result,
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );

    assert.strictEqual(Result.isFailure(result) ? result.failure : undefined, error);
    assert.deepEqual(logged, []);
  }),
);

const stopHolder = (child: NodeChildProcess.ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
    child.once("exit", () => resume(Effect.void));
    child.kill();
  });

/** Starts `command` in `cwd` and waits until it prints that it holds what it should. */
const holdWith = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env?: NodeJS.ProcessEnv,
) =>
  Effect.acquireRelease(
    Effect.callback<NodeChildProcess.ChildProcess>((resume) => {
      const child = NodeChildProcess.spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      child.once("error", (error) => resume(Effect.die(error)));
      child.once("exit", (code) => resume(Effect.die(new Error(`holder exited with ${code}`))));
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resume(Effect.succeed(child));
      });
    }),
    stopHolder,
  );

const holdAsWorkingFolder = (cwd: string) =>
  holdWith(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], cwd);

const expectNamed = (message: string, child: NodeChildProcess.ChildProcess, image: string) => {
  const named = new RegExp(`${image.replace(".", "\\.")} \\(pid ${child.pid}\\)`, "i");
  assert.match(message, named);
};

/** Removes a folder that a process works in a subfolder of, and gives the error naming it. */
const heldFolderError = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-holders-" });
  const nested = NodePath.join(root, "a", "b");
  NodeFS.mkdirSync(nested, { recursive: true });
  const child = yield* holdAsWorkingFolder(nested);
  const result = yield* fs
    .remove(root, { recursive: true })
    .pipe(Effect.catch(failNamingFolderHolders(root)), Effect.result);
  const error = Result.isFailure(result) ? result.failure : undefined;
  assert.instanceOf(error, FolderInUseError);
  return { child, error };
});

/** Collects the warnings that name a folder's holders: one per lookup that found any. */
const holderWarnings = () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ message }) => {
    if (JSON.stringify(message).includes("processes hold")) warnings.push(message);
  });
  return { warnings, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe.runIf(isWindowsHost)("on Windows", () => {
  it.layer(NodeServices.layer)("a folder removal that fails", (it) => {
    it.effect("names a process working in a subfolder", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { child, error } = yield* heldFolderError;

          expectNamed(error.message, child, "node.exe");
        }),
      ),
    );

    it.effect("logs the pid and program of the holder without its command line", () => {
      const { warnings, layer } = holderWarnings();
      return Effect.scoped(
        Effect.gen(function* () {
          const { child } = yield* heldFolderError;

          const logged = JSON.stringify(warnings);
          assert.match(logged, new RegExp(`\\{"pid":${child.pid},"image":"node\\.exe"\\}`, "i"));
          assert.notInclude(logged, "setInterval");
        }),
      ).pipe(Effect.provide(layer));
    });

    it.effect(
      "answers a folder still held from its recent lookup without looking it up again",
      () => {
        const { warnings, layer } = holderWarnings();
        return Effect.scoped(
          Effect.gen(function* () {
            const { error } = yield* heldFolderError;

            const holders = yield* folderHoldersOf([error.path], error.cause);

            assert.deepEqual(holders, error.holders);
            assert.lengthOf(warnings, 1);
          }),
        ).pipe(Effect.provide(layer));
      },
    );

    it.effect("does not name a holder that has exited since the folder was looked up", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { child, error } = yield* heldFolderError;
          yield* stopHolder(child);

          const holders = yield* folderHoldersOf([error.path], error.cause);

          assert.isFalse(holders.some(({ pid }) => pid === child.pid));
        }),
      ),
    );

    it.effect("looks a folder up again once its answer is ten minutes old", () => {
      const { warnings, layer } = holderWarnings();
      return Effect.scoped(
        Effect.gen(function* () {
          let now = 0;
          yield* Effect.acquireRelease(
            Effect.sync(() => vi.spyOn(performance, "now").mockImplementation(() => now)),
            (clock) => Effect.sync(() => clock.mockRestore()),
          );
          const { error } = yield* heldFolderError;
          now = 10 * 60_000;

          yield* folderHoldersOf([error.path], error.cause);

          assert.lengthOf(warnings, 2);
        }),
      ).pipe(Effect.provide(layer));
    });

    it.effect("names a process with a file open inside when the folder cannot be renamed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-holders-" });
          const held = NodePath.join(root, "deep", "held.txt");
          NodeFS.mkdirSync(NodePath.dirname(held), { recursive: true });
          NodeFS.writeFileSync(held, "held\n");
          // Node opens files shareable for deletion; .NET's FileShare.Read is not.
          const child = yield* holdWith(
            windowsPowerShellPath(yield* HostProcess.Environment),
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "$f = [IO.File]::Open($env:T3_HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('ready'); Start-Sleep -Seconds 300",
            ],
            NodeOS.tmpdir(),
            { T3_HELD_FILE: held },
          );

          const result = yield* fs
            .rename(root, `${root}-moved`)
            .pipe(Effect.catch(failNamingFolderHolders(root)), Effect.result);

          assert.isTrue(Result.isFailure(result));
          expectNamed(
            Result.isFailure(result) ? result.failure.message : "",
            child,
            "powershell.exe",
          );
        }),
      ),
    );
  });

  it.layer(layerTest)("a worktree removal that fails", (it) => {
    it.effect("names the process working in the worktree in the error the chat sees", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "held");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/held",
          });
          const child = yield* holdAsWorkingFolder(worktreePath);

          const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

          assert.isTrue(Result.isFailure(result));
          const message = Result.isFailure(result) ? result.failure.message : "";
          assert.include(message, "failed to delete");
          expectNamed(message, child, "node.exe");
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "feature/held");
        }),
      ),
    );
  });
});
