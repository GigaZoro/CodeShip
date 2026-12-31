// @effect-diagnostics nodeBuiltinImport:off -- Native stamps and sqlite fixtures are part of worktree release tests.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";
import { expect, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import { isDarwinHost, isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import {
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  setupProofName,
  writeSetupProof,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import { WindowsWorktreeInspectionError } from "../../../../scripts/lib/windows-worktree-files.ts";
import { layerRealGit } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { WorkspaceStatFs } from "../resourceTelemetry/HostResources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  executeTestGit,
  makeDriverHoldingIndexRefresh,
  withGitFileProtocol,
} from "../vcs/GitVcsDriverCore.testkit.ts";
import {
  canAutomaticallyPublish,
  retireDeliveredBranch,
  retireSavedWorkPin,
} from "./worktreeProvenance.ts";
import { workspacePathOverlaps } from "./workspaceLease.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
import { BackupLinks, isWorktreeEntryError } from "./worktreeBackup.ts";
import { savedCacheDigest } from "./setupCacheBackup.ts";
import { recoverSavedWork } from "./savedWorkRecovery.ts";
import {
  SAVED_WORK_PREFIX,
  WorktreeOwnershipStore,
  layer as WorktreeOwnershipStoreLayer,
  savedWorkRef,
} from "./WorktreeOwnershipStore.ts";
import {
  WorktreeBackupBatchTimeout,
  WorktreeBackupCacheTimeout,
  WorktreeBackupInventoryLimit,
  WorktreeBackupInventoryTimeout,
  decodeReleaseRequest,
  failureText,
  formatDarwinSymlinkLinkFailure,
  formatDirectoryMetadataProbeFailure,
  inspectQueueCheckout,
  listWorktreeBackups,
  parseDarwinDirectoryListing,
  parseLinuxPaxDirectoryArchive,
  queueWorktreeRelease,
  readWorktreeReleaseQueueHealth,
  recoverInterruptedWorktree,
  releaseHold,
  releasedWorktree,
  restoreSavedWork,
} from "./worktreeRelease.ts";
import { RELEASE_PROJECTION_TABLES_SQL } from "./worktreeRelease.testkit.ts";

type InspectorSpec = { readonly files?: true; readonly copyTo?: string };
const inspector = vi.hoisted(() => ({
  installed: true,
  /** The error Node reports for an inspection, or undefined to run the inspector. */
  failure: (_spec: InspectorSpec): Error | undefined => undefined,
  /** Changes the program that the inspector runs. */
  source: (source: string, _spec: InspectorSpec) => source,
}));
const inspectorWorks = () => {
  inspector.installed = true;
  inspector.failure = () => undefined;
  inspector.source = (source) => source;
};
/** What Node reports when the inspector's own limit of 3 minutes kills it. */
const killedInspector = () =>
  Object.assign(new Error("Command failed: /usr/bin/python3"), { killed: true, signal: "SIGTERM" });

vi.mock("node:child_process", async (importOriginal) => {
  const { promisify } = await import("node:util");
  const actual = await importOriginal<typeof import("node:child_process")>();
  const run = promisify(actual.execFile);
  const execFile = Object.assign(
    (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args),
    {
      [promisify.custom]: (...args: Parameters<typeof run>) => {
        const [file, program, options] = args;
        const [isolated, noSite, command, source, spec, ...rest] = program ?? [];
        // Tests also run python3 themselves, by its bare name or without the inspector's -S.
        if (
          file !== "/usr/bin/python3" ||
          noSite !== "-S" ||
          !isolated ||
          !command ||
          !source ||
          !spec
        )
          return run(...args);
        const selection = JSON.parse(spec) as InspectorSpec;
        const failure = inspector.failure(selection);
        return failure
          ? Object.assign(Promise.reject(failure), {
              child: { stdin: new NodeStream.PassThrough() },
            })
          : run(
              file,
              [isolated, noSite, command, inspector.source(source, selection), spec, ...rest],
              options,
            );
      },
    },
  );
  return { ...actual, execFile };
});

const disk = vi.hoisted(() => ({
  /** The error Node reports for a new folder, or undefined to create it. */
  refusal: (_folder: string): NodeJS.ErrnoException | undefined => undefined,
  /** What a call waits for, or undefined to run it at once. */
  turn: (_call: "mkdir" | "lstat", _path: string): Promise<void> | undefined => undefined,
  /** Told of each path that a call has read. */
  read: (_call: "readdir" | "lstat", _path: string) => {},
}));
const diskHasSpace = () => {
  disk.refusal = () => undefined;
};
const diskIsIdle = () => {
  disk.turn = () => undefined;
  disk.read = () => {};
};
const diskFull = () =>
  Object.assign(new Error("ENOSPC: no space left on device, mkdir"), {
    code: "ENOSPC",
    errno: -NodeOS.constants.errno.ENOSPC,
  });
/** libuv has no name for a reached quota. */
const quotaReached = () => {
  const code = `Unknown system error -${NodeOS.constants.errno.EDQUOT}`;
  return Object.assign(new Error(`${code}: ${code}, mkdir`), {
    code,
    errno: -NodeOS.constants.errno.EDQUOT,
  });
};

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdir = async (...[folder, options]: Parameters<typeof actual.mkdir>) => {
    await disk.turn("mkdir", String(folder));
    const refusal = disk.refusal(String(folder));
    if (!refusal) return actual.mkdir(folder, options);
    // Node's recursive mkdir passes on only a few errors and reports every other one as ENOENT.
    const recursive = typeof options === "object" && options?.recursive;
    if (recursive && !["EACCES", "ENOSPC", "ENOTDIR", "EPERM"].includes(refusal.code ?? ""))
      throw Object.assign(new Error("ENOENT: no such file or directory, mkdir"), {
        code: "ENOENT",
        errno: -NodeOS.constants.errno.ENOENT,
      });
    throw refusal;
  };
  const access = async (...args: Parameters<typeof actual.access>) => {
    if (args[0] !== "/usr/bin/python3" || inspector.installed) return actual.access(...args);
    throw Object.assign(new Error("ENOENT: no such file or directory, access"), { code: "ENOENT" });
  };
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    const entries = await actual.readdir(...args);
    disk.read("readdir", String(args[0]));
    return entries;
  }) as typeof actual.readdir;
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    await disk.turn("lstat", String(args[0]));
    const entry = await actual.lstat(...args);
    disk.read("lstat", String(args[0]));
    return entry;
  }) as typeof actual.lstat;
  return { ...actual, access, lstat, mkdir, readdir };
});

const windows = vi.hoisted(() => ({ refusal: undefined as Error | undefined }));

// Takes the Windows branch, and gives the refusal of its inspector, once a test sets one.
vi.mock("../../../../scripts/lib/windows-worktree-files.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../../scripts/lib/windows-worktree-files.ts")>();
  return {
    ...actual,
    get windowsSetupHost() {
      return actual.windowsSetupHost || windows.refusal !== undefined;
    },
    checkWindowsWorktreeFiles: (...args: Parameters<typeof actual.checkWindowsWorktreeFiles>) =>
      windows.refusal ? Promise.reject(windows.refusal) : actual.checkWindowsWorktreeFiles(...args),
  };
});

afterEach(() => {
  inspectorWorks();
  diskHasSpace();
  diskIsIdle();
  windows.refusal = undefined;
  vi.restoreAllMocks();
});

const layerWorktreeReleaseTest = Layer.merge(
  layerRealGit,
  WorktreeOwnershipStoreLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
);

const readQueuedRequest = (checkout: string) =>
  Effect.gen(function* () {
    const store = yield* WorktreeOwnershipStore;
    const row = yield* store.getWorkspace(checkout);
    if (!row?.requestJson) return yield* Effect.die(`missing release record for ${checkout}`);
    return yield* decodeReleaseRequest(row.requestJson);
  });

const runFile = NodeUtil.promisify(NodeChildProcess.execFile);
// A held checkout names the metadata check that failed.
const ignoredHold = /^ignored files have changed or lack a preserved copy \(\S.*\)$/;
const metadataHold =
  /^ignored files have changed or lack a preserved copy \(Ignored directory metadata cannot be preserved: \S.*\)$/;

// A released checkout is gone, so only a volume that folds case makes two spellings one path.
const volumeFolds = (root: string) =>
  Effect.promise(async () => {
    const [actual, flipped] = await Promise.all([
      NodeFSP.stat(root, { bigint: true }),
      NodeFSP.stat(NodePath.join(NodePath.dirname(root), NodePath.basename(root).toUpperCase()), {
        bigint: true,
      }).catch(() => null),
    ]);
    return flipped !== null && flipped.dev === actual.dev && flipped.ino === actual.ino;
  });

const receiptOwner = ThreadId.make("owner");
const receiptProject = ProjectId.make("project");
const receiptLineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: receiptOwner,
};
const releaseReceipt = (worktreePath: string) => ({
  threadId: receiptOwner,
  runId: "finished",
  branch: "feature",
  worktreePath,
  identity: "original",
  head: "1".repeat(40),
  durableRef: "refs/heads/main",
  family: [
    {
      threadId: receiptOwner,
      projectId: receiptProject,
      lineage: receiptLineage,
      runId: "finished",
    },
  ],
});

it.effect(
  "the shared real-Git test layer lifts Git's default deadline and the job host start limit",
  () =>
    Effect.gen(function* () {
      expect(Duration.isFinite(yield* GitVcsDriver.DefaultCommandTimeout)).toBe(false);
      expect(Duration.isFinite(yield* WindowsJobStartTimeout)).toBe(false);
    }).pipe(Effect.provide(layerWorktreeReleaseTest)),
);

it.effect("holds a valid case-variant release record without spreading damage to other paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-receipt-case-" }),
    );
    const original = path.join(root, "Checkout");
    const variant = path.join(root, "checkout");
    const folds = yield* volumeFolds(root);
    const thread = {
      id: ThreadId.make("stranger"),
      projectId: receiptProject,
      lineage: receiptLineage,
      branch: "feature",
      worktreePath: variant,
    };
    const request = releaseReceipt(original);
    const lookup = (checkoutExists: boolean) =>
      releasedWorktree(
        variant,
        thread,
        () => Effect.die("folded lookup must not consult lineage"),
        checkoutExists,
        () => Effect.die("folded lookup must not authorize a replacement"),
      );
    expect(yield* store.isReserved(variant)).toBe(false);
    expect(yield* lookup(false)).toBeNull();

    const encoded = JSON.stringify(request);
    yield* store.queueRelease({ request: request as never, requestJson: encoded });
    yield* store.setReleaseStage({
      worktreePath: original,
      state: "released",
      releaseStage: "released",
      requestJson: encoded,
    });

    expect(yield* store.isReserved(variant)).toBe(folds);
    if (folds)
      expect(yield* Effect.flip(lookup(false))).toMatchObject({
        _tag: "GitCommandError",
        detail: expect.stringContaining(original),
      });
    else expect(yield* lookup(false)).toBeNull();
    const unrelated = path.join(root, "unrelated");
    expect(yield* store.isReserved(unrelated)).toBe(false);
    yield* fs.makeDirectory(variant);
    const aliasesExisting = yield* fs.exists(original);
    if (!aliasesExisting) yield* fs.makeDirectory(original);
    expect(yield* store.isReserved(variant)).toBe(aliasesExisting);
    const result = yield* Effect.result(lookup(true));
    if (aliasesExisting) expect(result._tag).toBe("Failure");
    else expect(result).toMatchObject({ _tag: "Success", success: null });
    expect((yield* store.getWorkspace(original))?.requestJson).toBe(encoded);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.effect("tests case folding only with names whose case change converts back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-receipt-fold-" }),
    );
    const checkouts = path.join(root, "checkouts");
    yield* fs.makeDirectory(checkouts);
    // "ı" upper-cases to "I", which even a folding volume keeps apart from it.
    yield* fs.writeFileString(path.join(checkouts, "ı"), "");
    const original = path.join(checkouts, "Checkout");
    const req = releaseReceipt(original);
    yield* store.queueRelease({ request: req as never });
    yield* store.setReleaseStage({
      worktreePath: original,
      state: "released",
      releaseStage: "released",
    });
    expect(yield* store.isReserved(path.join(checkouts, "checkout"))).toBe(
      yield* volumeFolds(root),
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)("holds a released checkout after the server umask changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-released-mask-" }),
    );
    const checkout = path.join(root, "checkout");
    const request = {
      threadId: receiptOwner,
      runId: RunId.make("finished"),
      branch: "feature",
      worktreePath: checkout,
      identity: "original",
      head: "1".repeat(40),
      durableRef: "refs/heads/main",
      posixUmask: process.umask() ^ 0o020,
    };
    yield* store.queueRelease({ request });
    yield* store.setReleaseStage({
      worktreePath: checkout,
      state: "released",
      releaseStage: "released",
    });
    const thread = {
      id: receiptOwner,
      projectId: receiptProject,
      branch: request.branch,
      lineage: receiptLineage,
      worktreePath: checkout,
    };
    for (const exists of [false, true]) {
      if (exists) yield* fs.makeDirectory(checkout);
      const error = yield* Effect.flip(
        releasedWorktree(
          checkout,
          thread,
          () => Effect.die("unexpected lineage lookup"),
          exists,
          () => Effect.die("unexpected replacement"),
        ),
      );
      expect(error.message).toContain("umask changed");
      expect(yield* fs.exists(checkout)).toBe(exists);
    }
    expect(yield* fs.readDirectory(checkout)).toEqual([]);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a damaged release record in SQLite and accepts a valid setup record", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const sql = yield* SqlClient.SqlClient;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-receipt-" }),
    );
    const checkout = path.join(root, "checkout");
    const owner = ThreadId.make("owner");
    const thread = {
      id: owner,
      branch: "feature",
      projectId: ProjectId.make("project"),
      worktreePath: checkout,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: owner },
    };
    const lookup = releasedWorktree(
      checkout,
      thread,
      () => Effect.die("unexpected lineage lookup"),
      false,
      () => Effect.die("unexpected replacement"),
    );
    const request = {
      threadId: owner,
      branch: thread.branch,
      worktreePath: checkout,
      runId: RunId.make("finished"),
      identity: "original",
      head: "1".repeat(40),
      durableRef: "refs/heads/main",
    };
    const contents = JSON.stringify(request);
    yield* store.queueRelease({ request, requestJson: contents });
    yield* store.setReleaseStage({
      worktreePath: checkout,
      state: "active",
      releaseStage: "setup",
      requestJson: contents,
    });

    const hold = { _tag: "WorktreeReleaseReceiptError", receipt: checkout };
    for (const invalid of [
      "not-json",
      JSON.stringify({ ...request, worktreePath: path.join(root, "other") }),
      JSON.stringify({ ...request, unknownReleaseFormat: true }),
      JSON.stringify({ ...request, identity: "7/2/3/4", directoryIdentity: "8/9/10" }),
      JSON.stringify({ ...request, identity: "v2/2/3/4", directoryIdentity: "7/9/10" }),
    ]) {
      yield* sql`UPDATE workspaces SET request_json = ${invalid} WHERE canonical_path = ${checkout}`;
      expect(yield* Effect.flip(lookup)).toMatchObject(hold);
    }

    yield* sql`UPDATE workspaces SET request_json = ${contents} WHERE canonical_path = ${checkout}`;
    const accepted = yield* lookup;
    expect(accepted?.stage).toBe("setup");
    expect(accepted?.request).toEqual(request);
    expect(accepted?.contents).toBe(contents);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it("keeps the error code and the named file when a failure line is cut", () => {
  const file = `/${"deep/".repeat(300)}file.json`;
  const text = failureText(
    new Error("read failed", {
      cause: Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), {
        stderr: Buffer.from(`\nfatal: ${"x".repeat(2000)}\nsecond line`),
      }),
    }),
  );
  expect(text).toMatch(
    /^read failed: ENOENT: no such file or directory, open '\/deep\/[^…]*…[^…]*\/deep\/file\.json': fatal: x+…x+$/,
  );
  expect(text).toHaveLength("read failed".length + 2 * (": ".length + 1024));
});

const sealedCheckout = (
  options: {
    inPlace?: true;
    longRoot?: true;
    disposableOwner?: string;
    createdBy?: GitVcsDriver.GitVcsDriver["Service"];
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gitDriver = yield* GitVcsDriver.GitVcsDriver;
    const temporary = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-release-" }),
    );
    // Keeps every path a hold reports long on any machine. Windows stays short: Git there needs
    // core.longpaths beyond 260 characters.
    const longRoot = options.longRoot && !isWindowsHost;
    // On macOS a new file takes its folder's group, and /private/tmp gives one that this account is
    // not in: it could then neither set the setgid bit nor give a file back to that group.
    if (isDarwinHost) yield* fs.chown(temporary, process.getuid!(), process.getgid!());
    const root = longRoot ? path.join(temporary, "r".repeat(200)) : temporary;
    if (longRoot) yield* fs.makeDirectory(root);
    const project = path.join(root, "project");
    const checkout = path.join(root, "worktree");
    const git = (cwd: string, ...args: string[]) =>
      executeTestGit(gitDriver, { operation: "test.worktreeRelease", cwd, args }).pipe(
        Effect.map(({ stdout }) => stdout.trimEnd()),
      );
    yield* git(root, "init", "-b", "main", project);
    yield* fs.writeFileString(
      path.join(project, ".gitignore"),
      "node_modules/\n.t3/\ndist/\n.env\n",
    );
    yield* git(project, "add", ".gitignore");
    yield* git(
      project,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "base",
    );
    if (options.createdBy || options.disposableOwner) {
      yield* (options.createdBy ?? gitDriver).createWorktree(
        {
          cwd: project,
          path: checkout,
          refName: "main",
          newRefName: "feature",
        },
        options.disposableOwner ? { disposableOwner: options.disposableOwner } : undefined,
      );
    } else yield* git(project, "worktree", "add", "-b", "feature", checkout);
    const modules = path.join(checkout, "node_modules");
    yield* fs.makeDirectory(modules);
    yield* fs.writeFileString(path.join(modules, "installed.js"), "package contents");
    yield* fs.makeDirectory(path.join(checkout, ".t3"));
    const marker = "1a2b3c4d-1234-4567-8910-1a2b3c4d5e6f\n";
    yield* fs.writeFileString(path.join(checkout, ".t3/setup-done"), marker);
    // Windows setup links no env file here: creating a symlink there needs a privilege.
    const env = path.join(project, ".env");
    const link = path.join(checkout, ".env");
    if (!isWindowsHost) {
      yield* fs.writeFileString(env, "test workspace secret");
      yield* fs.symlink(env, link);
    }
    const admin = yield* git(checkout, "rev-parse", "--absolute-git-dir");
    const head = yield* git(checkout, "rev-parse", "HEAD");
    yield* Effect.promise(async (signal) =>
      writeSetupProof(admin, path.join(admin, "staging-proof"), {
        root: project,
        checkout: setupFileStamp(
          await NodeFSP.lstat(path.join(checkout, ".git"), { bigint: true }),
        ),
        head,
        marker,
        ...(await sealSetupTrees(checkout, ["node_modules"], signal)),
        markerMetadataV1: await sealSetupMarkers(checkout, "setup-done", signal),
        ...(options.inPlace ? { inPlace: true as const } : {}),
        links: isWindowsHost
          ? []
          : [{ name: ".env", stamp: setupFileStamp(await NodeFSP.lstat(link, { bigint: true })) }],
      }),
    );
    return { fs, path, root, project, checkout, modules, admin, head, git };
  });

const queueRelease = (
  fixture: { root: string; checkout: string },
  runId = "finished",
  options?: {
    readonly alsoDurable?: readonly string[];
    readonly saveIgnored?: boolean;
    readonly stateDir?: string;
  },
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* queueWorktreeRelease({
      stateDir: options?.stateDir ?? path.join(fixture.root, "state"),
      threadId: "thread",
      runId,
      worktreePath: fixture.checkout,
      durableRef: "refs/heads/main",
      ...(options?.alsoDurable ? { alsoDurable: options.alsoDurable } : {}),
      ...(options?.saveIgnored === undefined ? {} : { saveIgnored: options.saveIgnored }),
    });
  });

const queuedCheckout = () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    yield* queueRelease(fixture);
    return { ...fixture, request: yield* readQueuedRequest(fixture.checkout) };
  });

const savedCheckout = Effect.fn("test.savedCheckout")(function* (
  options: { readonly multipleBatches?: boolean; readonly automatic?: true } = {},
) {
  const { multipleBatches = false, automatic } = options;
  const fixture = yield* sealedCheckout();
  const { root, project, checkout, path, fs, git } = fixture;
  if (multipleBatches) {
    const file = new Uint8Array(5 * 1024 * 1024);
    for (const name of ["first", "last"]) yield* fs.writeFile(path.join(checkout, name), file);
    yield* git(checkout, "add", "first", "last");
    yield* git(
      checkout,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "two batches",
    );
  }
  const generation = "a".repeat(64);
  const binding = yield* inspectQueueCheckout(checkout, "feature");
  if (!binding) return yield* Effect.die("missing checkout");
  const saveAt = (stateDir: string) =>
    queueWorktreeRelease({
      stateDir,
      threadId: "thread",
      runId: "finished",
      worktreePath: checkout,
      durableRef: savedWorkRef({ automatic, generation }, binding.head),
      save: {
        ...binding,
        branch: "feature",
        projectRoot: project,
        projectId: receiptProject,
        generation,
        ...(automatic ? { automatic } : {}),
      },
    });
  return { ...fixture, save: saveAt(path.join(root, "state")), saveAt, head: binding.head };
});

it.live("keeps an idle save publishable and retires its pin without a private origin", () =>
  Effect.gen(function* () {
    const { checkout, project, save, git, root, path } = yield* savedCheckout({ automatic: true });
    yield* save;
    const request = yield* readQueuedRequest(checkout);
    expect(request.durableRef.startsWith(SAVED_WORK_PREFIX + "idle/")).toBe(true);
    expect(
      yield* git(project, "for-each-ref", "--format=%(objectname)", "refs/t3/saved-origin/"),
    ).toBe("");
    const driver = yield* GitVcsDriver.GitVcsDriver;
    expect(yield* canAutomaticallyPublish(driver, checkout, request.branch)).toBe(true);
    const store = yield* WorktreeOwnershipStore;
    const row = yield* store.getWorkspace(checkout);
    expect(
      yield* store.withdrawRelease({
        worktreePath: checkout,
        expectedRequestJson: row!.requestJson!,
      }),
    ).toBe(true);
    expect(yield* retireSavedWorkPin(request, project, path.join(root, "state"))).toBe(true);
    expect(
      yield* git(
        project,
        "for-each-ref",
        "--format=%(refname)",
        SAVED_WORK_PREFIX,
        "refs/t3/saved-origin/",
      ),
    ).toBe("");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each([
  { when: "before its pin", write: "create refs/t3/saved-owner/", fault: "move-branch" },
  { when: "after its pin and origin", write: "create refs/t3/saved-origin/", fault: "move-branch" },
  {
    when: "after its pin vanishes before verification",
    write: "create refs/t3/saved-origin/",
    fault: "delete-pin",
  },
  {
    when: "after its pin moves to another commit",
    write: "create refs/t3/saved-origin/",
    fault: "move-pin",
  },
] as const)("leaves no private origin behind when a save is refused $when", ({ write, fault }) =>
  Effect.gen(function* () {
    const { checkout, project, save, git } = yield* savedCheckout();
    let movedPinRef: string | undefined;
    let movedPinCommit: string | undefined;
    const moved = yield* save.pipe(
      Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
        ...driver,
        execute: (input) =>
          driver.execute(input).pipe(
            Effect.tap(() =>
              input.stdin?.includes(write)
                ? Effect.gen(function* () {
                    const next = yield* git(
                      checkout,
                      "-c",
                      "user.name=Test",
                      "-c",
                      "user.email=test@example.invalid",
                      "commit-tree",
                      "HEAD^{tree}",
                      "-p",
                      "HEAD",
                      "-m",
                      "moved during save",
                    );
                    const pinRef = input.stdin
                      ?.split("\n")
                      .find((line) => line.startsWith(`create ${SAVED_WORK_PREFIX}`))
                      ?.split(" ")[1];
                    if (fault === "move-branch") {
                      yield* git(checkout, "update-ref", "refs/heads/feature", next);
                    } else if (fault === "delete-pin" && pinRef) {
                      yield* git(project, "update-ref", "-d", pinRef);
                    } else if (fault === "move-pin" && pinRef) {
                      movedPinRef = pinRef;
                      movedPinCommit = next;
                      yield* git(project, "update-ref", pinRef, next);
                    }
                  }).pipe(Effect.orDie)
                : Effect.void,
            ),
          ),
      })),
      Effect.flip,
    );
    expect(String(moved)).not.toBe("");
    expect(String(moved)).not.toContain("still pinned");
    if (write === "create refs/t3/saved-origin/") {
      expect(String(moved)).toContain("before the save was queued");
    }
    expect(
      yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/saved-origin/"),
    ).toBe("");
    if (fault === "move-pin") {
      // Changed refs created concurrently must be preserved while the newly created origin is removed.
      expect(yield* git(project, "rev-parse", movedPinRef!)).toBe(movedPinCommit);
    } else {
      expect(yield* git(project, "for-each-ref", "--format=%(refname)", SAVED_WORK_PREFIX)).toBe(
        "",
      );
      expect(
        yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/saved-owner/"),
      ).toBe("");
      expect(
        yield* canAutomaticallyPublish(yield* GitVcsDriver.GitVcsDriver, checkout, "feature"),
      ).toBe(true);
    }
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "retires an unpublished saved-owner claim on refusal so another home can save, while preserving pre-existing claims",
  () =>
    Effect.gen(function* () {
      const { checkout, project, save, saveAt, git, fs, root, path } = yield* savedCheckout();
      const dirtyFile = path.join(checkout, "dirty-after-intent.txt");
      const refused = yield* save.pipe(
        Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
          ...driver,
          execute: (input) =>
            driver
              .execute(input)
              .pipe(
                Effect.tap(() =>
                  input.stdin?.includes("create refs/t3/saved-owner/")
                    ? fs.writeFileString(dirtyFile, "dirty\n").pipe(Effect.orDie)
                    : Effect.void,
                ),
              ),
        })),
        Effect.flip,
      );
      expect(String(refused)).not.toBe("");
      expect(
        yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/saved-owner/"),
      ).toBe("");

      // Remove the transient dirty file; a different home can now legitimately claim & save it.
      yield* fs.remove(dirtyFile);
      const otherState = path.join(root, "other-home-state");
      expect(yield* saveAt(otherState)).toBeDefined();
      const existingOwnerRef = yield* git(
        project,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/t3/saved-owner/",
      );
      expect(existingOwnerRef).not.toBe("");

      // A refused retry from the same owner must preserve its pre-existing owner claim.
      yield* saveAt(otherState).pipe(
        Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
          ...driver,
          execute: (input) =>
            driver
              .execute(input)
              .pipe(
                Effect.tap(() =>
                  input.stdin?.includes("verify refs/t3/saved-owner/")
                    ? fs.writeFileString(dirtyFile, "dirty-again\n").pipe(Effect.orDie)
                    : Effect.void,
                ),
              ),
        })),
        Effect.flip,
      );
      yield* fs.remove(dirtyFile, { force: true });
      expect(
        yield* git(
          project,
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          "refs/t3/saved-owner/",
        ),
      ).toBe(existingOwnerRef);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "persists restored lastKnownHeadSha across wake and retires the obsolete recovery pin in Git",
  () =>
    Effect.gen(function* () {
      const { checkout, project, save, git, head, root, path } = yield* savedCheckout({
        automatic: true,
      });
      const stateDir = path.join(root, "state");
      const store = yield* WorktreeOwnershipStore;
      yield* save;
      const queued = yield* store.getWorkspace(checkout);
      expect(queued?.requestJson).toBeTruthy();
      const claim = yield* store.claimRelease({
        worktreePath: checkout,
        stage: "releasing",
        expectedRequestJson: queued!.requestJson!,
      });
      expect(claim.claimed).toBe(true);
      if (!claim.claimed) return;
      yield* git(project, "worktree", "remove", "--force", checkout);
      expect(
        yield* store.completeRelease({
          worktreePath: checkout,
          claimToken: claim.claimToken,
          expectedRequestJson: queued!.requestJson!,
        }),
      ).toBe(true);
      const released = yield* store.getWorkspace(checkout);
      expect(released?.state).toBe("released");
      expect(released?.lastKnownHeadSha).toBeNull();

      const request = yield* decodeReleaseRequest(released!.requestJson!);
      yield* recoverSavedWork(store, request, released!.requestJson!, project, false, () =>
        Effect.succeed(null),
      );
      const afterRestore = yield* store.getWorkspace(checkout);
      expect(afterRestore?.releaseStage).toBe("setup");
      expect(afterRestore?.lastKnownHeadSha).toBe(head);

      expect(
        yield* store.setReleaseStage({
          worktreePath: checkout,
          state: "active",
          releaseStage: null,
          lastKnownHeadSha: head,
          requestJson: null,
          holdReason: null,
          expectedReleaseStage: "setup",
          expectedRequestJson: released!.requestJson!,
        }),
      ).toBe(true);
      const active = yield* store.getWorkspace(checkout);
      expect(active?.lastKnownHeadSha).toBe(head);
      expect(yield* retireSavedWorkPin(request, project, stateDir)).toBe(true);
      expect(yield* git(project, "for-each-ref", "--format=%(refname)", SAVED_WORK_PREFIX)).toBe(
        "",
      );
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "preserves a pre-existing pin while deleting only the newly created origin on refusal",
  () =>
    Effect.gen(function* () {
      const { checkout, project, save, git } = yield* savedCheckout();
      const head = yield* git(checkout, "rev-parse", "HEAD");
      const preExistingPin = `${SAVED_WORK_PREFIX}${"a".repeat(64)}/${head}`;
      yield* git(project, "update-ref", preExistingPin, head);
      const moved = yield* save.pipe(
        Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
          ...driver,
          execute: (input) =>
            driver.execute(input).pipe(
              Effect.tap(() =>
                input.stdin?.includes("create refs/t3/saved-origin/")
                  ? Effect.gen(function* () {
                      const next = yield* git(
                        checkout,
                        "-c",
                        "user.name=Test",
                        "-c",
                        "user.email=test@example.invalid",
                        "commit-tree",
                        "HEAD^{tree}",
                        "-p",
                        "HEAD",
                        "-m",
                        "moved with existing pin",
                      );
                      yield* git(checkout, "update-ref", "refs/heads/feature", next);
                    }).pipe(Effect.orDie)
                  : Effect.void,
              ),
            ),
        })),
        Effect.flip,
      );
      expect(String(moved)).toContain("still pinned");
      expect(yield* git(project, "rev-parse", preExistingPin)).toBe(head);
      expect(
        yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/saved-origin/"),
      ).toBe("");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("claims a saved checkout before a backup and blocks competing homes", () =>
  Effect.gen(function* () {
    const { checkout, save, saveAt, git, head, root, path, fs } = yield* savedCheckout();
    const admin = yield* git(checkout, "rev-parse", "--absolute-git-dir");
    const common = yield* git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir");
    yield* fs.writeFileString(path.join(admin, "gc.log"), "diagnostic");
    const intent = yield* save.pipe(
      Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
        ...driver,
        execute: (input) =>
          input.stdin?.includes("create refs/t3/saved-owner/")
            ? Effect.gen(function* () {
                const files = yield* fs.readDirectory(common).pipe(Effect.orDie);
                expect(files.filter((name) => name.startsWith("t3-worktree-gc-"))).toEqual([]);
                return yield* driver.execute(input);
              })
            : driver.execute(input),
      })),
    );
    expect(intent).toBeDefined();
    const refused = yield* Effect.flip(saveAt(path.join(root, "other-state")));
    expect(String(refused)).toContain("another owner");
    expect(
      yield* git(checkout, "for-each-ref", "--format=%(objectname)", "refs/t3/saved-origin/"),
    ).toBe(head);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("proves the saved tree offline beside its destination and removes the trial", () =>
  Effect.gen(function* () {
    const { root, checkout, save, fs, path } = yield* savedCheckout({ multipleBatches: true });
    const indexes = new Set<string>();
    const disks = new Set<string>();
    yield* save.pipe(
      Effect.provideService(WorkspaceStatFs, async (dir) => {
        disks.add(dir);
        return { blocks: 100, bsize: 1024 * 1024, bavail: 6 };
      }),
      Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
        ...driver,
        execute: (input) => {
          const index = input.env?.GIT_INDEX_FILE;
          if (index) {
            expect(input.env).toMatchObject({ GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
            indexes.add(index);
          }
          return driver.execute(input);
        },
      })),
    );
    expect(indexes.size).toBeGreaterThan(0);
    expect([...disks]).toEqual([root]);
    for (const index of indexes) {
      expect(path.dirname(path.dirname(index))).toBe(root);
      expect(yield* fs.exists(path.dirname(index))).toBe(false);
    }
    expect((yield* readQueuedRequest(checkout)).savedWork).toBeDefined();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("keeps a private origin after the saved pin rotates", () =>
  Effect.gen(function* () {
    const { checkout, save, git, head, root, path, project } = yield* savedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    for (const name of ["origin", "other"]) {
      const remote = path.join(root, name + ".git");
      yield* git(root, "init", "--bare", remote);
      yield* git(project, "remote", "add", name, remote);
    }
    yield* git(checkout, "update-ref", "refs/remotes/origin/feature", head);
    yield* save;
    const request = yield* readQueuedRequest(checkout);
    yield* git(checkout, "update-ref", "-d", request.durableRef, head);
    expect(
      yield* git(checkout, "for-each-ref", "--format=%(objectname)", "refs/t3/saved-origin/"),
    ).toBe(head);
    for (const name of ["origin", "other"])
      expect(yield* git(checkout, "ls-remote", "--heads", name)).toBe("");
    const publish = (name: string) => canAutomaticallyPublish(driver, checkout, "feature", name);
    yield* git(
      checkout,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "descendant",
    );
    expect(yield* publish("origin")).toBe(false);
    yield* git(checkout, "push", "other", "HEAD:refs/heads/feature");
    expect(yield* publish("other")).toBe(true);
    expect(yield* publish("origin")).toBe(false);
    const rewritten = yield* git(
      project,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit-tree",
      "HEAD^{tree}",
      "-m",
      "rewritten",
    );
    yield* git(checkout, "reset", "--hard", rewritten);
    expect(yield* publish("origin")).toBe(false);
    expect(yield* git(checkout, "ls-remote", "--heads", "origin")).toBe("");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), withGitFileProtocol, Effect.scoped),
);

it.live.each(["pushurl", "pushInsteadOf", "remote name with a slash"] as const)(
  "publishes a branch without saved work to any push destination, and saved work only where it can check (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { checkout, save, git, root, path, project } = yield* savedCheckout();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const name = scenario === "remote name with a slash" ? "my-org/upstream" : "origin";
      const [fetched, pushed] = [path.join(root, "fetched.git"), path.join(root, "pushed.git")];
      for (const remote of [fetched, pushed]) yield* git(root, "init", "--bare", remote);
      yield* git(project, "remote", "add", name, fetched);
      if (scenario === "pushurl") yield* git(project, "remote", "set-url", "--push", name, pushed);
      if (scenario === "pushInsteadOf")
        yield* git(project, "config", `url.${pushed}.pushInsteadOf`, fetched);
      const publish = canAutomaticallyPublish(driver, checkout, "feature", name);

      expect(yield* publish).toBe(true);
      yield* save;
      expect(yield* publish).toBe(false);
      yield* git(checkout, "push", name, "HEAD:refs/heads/feature");
      expect(yield* publish).toBe(scenario === "remote name with a slash");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), withGitFileProtocol, Effect.scoped),
);

it.live.each([
  "delivered",
  "renamed",
  "symbolic alias",
  "another branch base",
  "name reused",
  "reuse during verification",
  "unique reflog",
  "custom config",
  "path in use",
] as const)("binds a disposable branch to the checkout the app created (%s)", (scenario) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout({ disposableOwner: "thread" });
    const { checkout, project, git, head } = fixture;
    if (scenario === "renamed") yield* git(checkout, "branch", "-m", "app/generated");
    yield* queueRelease(fixture);
    expect(
      yield* git(project, "for-each-ref", "--format=%(objectname)", "refs/t3/disposable/"),
    ).toBe(head);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* retireDeliveredBranch(request, project)).toBe(false);
    yield* git(project, "worktree", "remove", "--force", checkout);
    if (scenario === "name reused") {
      yield* git(project, "branch", "-D", "feature");
      yield* git(project, "branch", "feature", head);
    } else if (scenario === "unique reflog") {
      const orphan = yield* git(
        project,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit-tree",
        "HEAD^{tree}",
        "-m",
        "keep",
      );
      yield* git(project, "update-ref", "refs/heads/feature", orphan, head);
      yield* git(project, "update-ref", "refs/heads/feature", head, orphan);
    } else if (scenario === "custom config") {
      yield* git(project, "config", "branch.feature.description", "customer notes");
    } else if (scenario === "symbolic alias") {
      yield* git(project, "symbolic-ref", "refs/heads/alias", "refs/heads/feature");
    } else if (scenario === "another branch base") {
      yield* git(project, "config", "branch.another.t3-merge-base", "feature");
    } else if (scenario === "path in use") {
      yield* git(project, "worktree", "add", "--detach", checkout, head);
    }
    const first = yield* retireDeliveredBranch(request, project).pipe(
      Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
        ...driver,
        execute: (input) =>
          driver.execute(input).pipe(
            Effect.tap(() =>
              scenario === "reuse during verification" && input.args[0] === "worktree"
                ? Effect.gen(function* () {
                    yield* git(project, "branch", "-D", "feature");
                    yield* git(project, "branch", "feature", head);
                  }).pipe(Effect.orDie)
                : Effect.void,
            ),
          ),
      })),
    );
    const delivered = scenario === "delivered" || scenario === "renamed";
    expect(first).toBe(delivered);
    expect(yield* retireDeliveredBranch(request, project)).toBe(false);
    expect(
      yield* git(project, "for-each-ref", "--format=%(objectname)", "refs/heads/" + request.branch),
    ).toBe(delivered ? "" : head);
    if (scenario === "custom config")
      expect(yield* git(project, "config", "branch.feature.description")).toBe("customer notes");
    if (scenario === "delivered") {
      const workflow = yield* GitWorkflow.GitWorkflowService;
      yield* workflow.createWorktree(
        { cwd: project, path: checkout, refName: "main", newRefName: "feature" },
        {
          releasedBranch: {
            previousHead: request.head,
            baseRef: "main",
            durableRefs: [request.durableRef],
          },
        },
      );
      expect(yield* git(checkout, "rev-parse", "HEAD")).toBe(head);
      expect(yield* git(checkout, "branch", "--show-current")).toBe("feature");
      expect(yield* retireDeliveredBranch(request, project)).toBe(false);
    }
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("reserves the full destination for restore even when a single batch fits", () =>
  Effect.gen(function* () {
    const { project, checkout, save, fs, git } = yield* savedCheckout({ multipleBatches: true });
    yield* save;
    const request = yield* readQueuedRequest(checkout);
    yield* git(project, "worktree", "remove", "--force", checkout);
    let reserved = false;
    const attempt = restoreSavedWork(
      request,
      project,
      false,
      Effect.sync(() => (reserved = true)),
    );
    const shortage = yield* Effect.result(
      attempt.pipe(
        Effect.provideService(WorkspaceStatFs, async () => ({
          blocks: 100,
          bsize: 1024 * 1024,
          bavail: 7,
          volumeId: "volume",
        })),
      ),
    );
    expect(reserved).toBe(false);
    expect(shortage).toMatchObject({ _tag: "Failure", failure: { reason: "disk_full" } });
    expect(yield* fs.exists(checkout)).toBe(false);
    yield* attempt.pipe(
      Effect.provideService(WorkspaceStatFs, async () => ({
        blocks: 100,
        bsize: 1024 * 1024,
        bavail: 12,
        volumeId: "volume",
      })),
    );
    expect(yield* git(checkout, "rev-parse", "HEAD")).toBe(request.head);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["withdrawn", "history", "wrong owner", "different home"] as const)(
  "compacts a redundant saved pin only after its obligations end (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { project, checkout, save, root, path, git, head } = yield* savedCheckout();
      yield* save;
      const request = yield* readQueuedRequest(checkout);
      const stateDir = path.join(root, "state");
      const retire = () =>
        retireSavedWorkPin(
          scenario === "wrong owner" ? { ...request, threadId: ThreadId.make("wrong") } : request,
          project,
          scenario === "different home" ? path.join(root, "other-state") : stateDir,
        );
      expect(yield* retire()).toBe(false);
      if (scenario === "history") {
        const old = yield* git(
          project,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit-tree",
          "HEAD^{tree}",
          "-m",
          "preserve",
        );
        yield* git(project, "update-ref", "--create-reflog", request.durableRef, old, head);
        yield* git(project, "update-ref", request.durableRef, head, old);
      }
      const store = yield* WorktreeOwnershipStore;
      const row = yield* store.getWorkspace(checkout);
      expect(
        yield* store.withdrawRelease({
          worktreePath: checkout,
          expectedRequestJson: row!.requestJson!,
        }),
      ).toBe(true);
      expect(yield* retire()).toBe(scenario === "withdrawn");
      expect(yield* retire()).toBe(false);
      expect(
        yield* git(project, "for-each-ref", "--format=%(objectname)", request.durableRef),
      ).toBe(scenario === "withdrawn" ? "" : head);
      expect(
        yield* git(project, "for-each-ref", "--format=%(objectname)", "refs/t3/saved-origin/"),
      ).toBe(head);
      expect(
        yield* canAutomaticallyPublish(yield* GitVcsDriver.GitVcsDriver, checkout, request.branch),
      ).toBe(false);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a saved checkout when the branch moves while reserving its return", () =>
  Effect.gen(function* () {
    const { project, checkout, save, fs, git, head } = yield* savedCheckout();
    yield* save;
    const request = yield* readQueuedRequest(checkout);
    const moved = yield* git(
      project,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit-tree",
      "HEAD^{tree}",
      "-m",
      "new work",
    );
    yield* git(project, "worktree", "remove", "--force", checkout);
    const reserve = git(project, "update-ref", "refs/heads/feature", moved, head).pipe(
      Effect.as(true),
      Effect.orDie,
    );
    yield* Effect.flip(restoreSavedWork(request, project, false, reserve));
    expect(yield* fs.exists(checkout)).toBe(false);
    expect(yield* git(project, "rev-parse", "feature")).toBe(moved);
    expect(yield* git(project, "rev-parse", request.durableRef)).toBe(head);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "retains metadata already on a tracked file when release is queued",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout, project } = fixture;
      const tracked = path.join(checkout, ".gitignore");
      const darwin = (yield* HostProcess.Platform) === "darwin";
      const fork = tracked + "/..namedfork/rsrc";
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      if (darwin) yield* fs.writeFileString(fork, "owner data");
      else
        yield* Effect.promise(() =>
          runFile("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; os.setxattr(sys.argv[1], 'user.codeship', b'owner data')",
            tracked,
          ]),
        );
      const failure = yield* Effect.flip(queueRelease(fixture));
      expect(failure.message).toContain(
        darwin ? 'resource fork at ".gitignore"' : 'extended attributes or ACL at ".gitignore"',
      );
      expect(yield* readQueuedRequest(checkout)).toEqual(request);
      expect(yield* releaseHold(request, project)).toContain(
        darwin ? 'resource fork at ".gitignore"' : 'extended attributes or ACL at ".gitignore"',
      );
      if (darwin) {
        expect(yield* fs.readFileString(fork)).toBe("owner data");
        yield* Effect.promise(() =>
          runFile("/usr/bin/xattr", ["-d", "com.apple.ResourceFork", tracked]),
        );
      } else
        yield* Effect.promise(() =>
          runFile("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; assert os.getxattr(sys.argv[1], 'user.codeship') == b'owner data'; os.removexattr(sys.argv[1], 'user.codeship')",
            tracked,
          ]),
        );
      expect(yield* releaseHold(request, project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "binds stricter permissions to the exact release and tracked blob",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { checkout, fs, project, path } = fixture;
      const file = path.join(checkout, ".gitignore");
      const original = yield* fs.readFileString(file);
      yield* fs.chmod(file, 0o600);
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(request, project)).toBeNull();
      expect(
        yield* releaseHold({ ...request, runId: RunId.make("other") }, project),
      ).not.toBeNull();
      const saved = request.trackedModesV1!;
      for (const change of [{ path: "other" }, { uid: saved.files[0]!.uid + 1 }, { mode: 0o644 }]) {
        const altered = {
          ...request,
          trackedModesV1: { ...saved, files: [{ ...saved.files[0]!, ...change }] },
        };
        expect(yield* Effect.isFailure(decodeReleaseRequest(JSON.stringify(altered)))).toBe(true);
      }
      const pointer = path.join(fixture.admin, "gitdir");
      yield* fs.rename(pointer, path.join(fixture.root, "old-pointer"));
      yield* fs.writeFileString(
        pointer,
        yield* fs.readFileString(path.join(fixture.root, "old-pointer")),
      );
      expect(yield* releaseHold(request, project)).toContain("different checkout");
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      yield* queueRelease(fixture);
      const refreshed = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(refreshed, project)).toBeNull();
      const alias = path.join(fixture.root, "alias");
      yield* fs.link(file, alias);
      expect(yield* releaseHold(refreshed, project)).toContain("hard links");
      yield* fs.remove(alias);
      yield* fs.remove(file);
      yield* fs.writeFileString(file, original);
      yield* fs.chmod(file, 0o600);
      expect(yield* releaseHold(refreshed, project)).not.toBeNull();
      yield* fs.writeFileString(file, original + "local\n");
      const error = yield* Effect.flip(queueRelease(fixture));
      expect(error.message).toContain("blob");
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      expect(yield* fs.readFileString(file)).toBe(original + "local\n");
      expect(yield* readQueuedRequest(checkout)).toEqual(refreshed);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each([
  "another branch",
  "a branch with a trailing non-breaking space",
  "a symbolic branch alias",
  "detached HEAD",
  "a different reachable commit",
] as const)("holds the queued checkout when its HEAD switches to %s", (change) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { git, project, checkout, head } = fixture;
    const store = yield* WorktreeOwnershipStore;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* releaseHold(request, project)).toBeNull();
    if (change === "a different reachable commit") {
      yield* git(
        project,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "new durable commit",
      );
      yield* git(checkout, "reset", "--hard", "main");
      expect(yield* git(checkout, "rev-parse", "HEAD")).not.toBe(head);
    } else {
      if (change === "another branch") yield* git(checkout, "switch", "-c", "other");
      else if (change === "a branch with a trailing non-breaking space")
        yield* git(checkout, "switch", "-c", "feature\u00a0");
      else if (change === "detached HEAD") yield* git(checkout, "switch", "--detach", head);
      else {
        yield* git(checkout, "symbolic-ref", "refs/heads/alias", "refs/heads/feature");
        yield* git(checkout, "symbolic-ref", "HEAD", "refs/heads/alias");
      }
      expect(yield* git(checkout, "rev-parse", "HEAD")).toBe(head);
    }
    expect(yield* releaseHold(request, project)).toBe(
      change === "a different reachable commit"
        ? "checkout HEAD changed since release was queued"
        : "checkout branch changed since release was queued",
    );
    expect((yield* store.getWorkspace(checkout))?.releaseStage).toBe("queued");
    if (change === "a branch with a trailing non-breaking space") {
      yield* store.withdrawRelease({ worktreePath: checkout });
      yield* queueRelease(fixture);
      const exact = yield* readQueuedRequest(checkout);
      expect(exact.branch).toBe("feature\u00a0");
      expect(yield* releaseHold(exact, project)).toBeNull();
    }
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a newly set pull request base after an absent base was queued", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(fixture.checkout);
    yield* driver.execute({
      operation: "test.setBase",
      cwd: fixture.project,
      args: ["config", "--local", "branch.feature.t3-merge-base", "main"],
    });
    expect(yield* releaseHold(request, fixture.project)).toBe(
      "the recorded pull request base changed",
    );
    const { branchBase: _branchBase, ...unrecorded } = request;
    expect(yield* releaseHold(unrecorded, fixture.project)).toBe(
      "the release receipt predates base recording; queue the release again",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["refs/heads/main", "refs/remotes/origin/main"] as const)(
  "queues an explicit local or remote base ref: %s",
  (ref) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({
        operation: "test.setBase",
        cwd: fixture.project,
        args: ["config", "--local", "branch.feature.t3-merge-base-ref", ref],
      });
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(fixture.checkout);
      expect(request.branchBase?.ref).toBe(ref);
      expect(yield* releaseHold(request, fixture.project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("release-queue lists a queued release by the name the queue prints, not as a file", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const stateDir = fixture.path.join(fixture.root, "state");
    const { file } = yield* queueRelease(fixture);
    const pending = yield* readWorktreeReleaseQueueHealth(stateDir);
    expect({
      listed: pending.map((entry) => entry.file),
      requestFile: yield* fixture.fs.exists(
        fixture.path.join(stateDir, WORKTREE_RELEASE_DIRECTORY, file),
      ),
    }).toEqual({ listed: [file], requestFile: false });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it("the ship skill confirms a queued release through release-queue, not a request file", async () => {
  const shipSkill = await NodeFSP.readFile(
    new URL("../../../../.agents/skills/ship/SKILL.md", import.meta.url),
    "utf8",
  );
  const releaseStep = shipSkill.slice(
    shipSkill.indexOf("## 7. Release the topic checkout"),
    shipSkill.indexOf("## 8. Report and settle"),
  );
  expect({
    namesQueueCheck: releaseStep.includes("`t3 thread release-queue --json`"),
    namesRequestDirectory: releaseStep.includes(WORKTREE_RELEASE_DIRECTORY),
    // The server releases managed checkouts itself, so the skill queues none by hand.
    queuesByHand: releaseStep.includes("release-worktree"),
  }).toEqual({ namesQueueCheck: true, namesRequestDirectory: false, queuesByHand: false });
});

const withGitStderr = (stderr: string) =>
  Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
    ...driver,
    execute: (input) =>
      driver
        .execute(input)
        .pipe(Effect.map((result) => ({ ...result, stderr: result.stderr + stderr }))),
  }));

it.live("refuses a checkout whose Git inspection printed stderr, without quoting its values", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      queueRelease(yield* sealedCheckout()).pipe(
        withGitStderr("warning: https://token@example.com/repo\n"),
      ),
    );
    expect(error).toMatchObject({
      _tag: "GitCommandError",
      detail: "Incomplete Git inspection",
      diagnostics: "Git said: warning: (message withheld)",
    });
  }).pipe(Effect.scoped, Effect.provide(layerWorktreeReleaseTest)),
);

it.live.each([
  { name: "invalid base name", property: "t3-merge-base", value: "bad..name" },
  { name: "invalid legacy name", property: "gh-merge-base", value: "bad..legacy" },
  { name: "wrong ref prefix", property: "t3-merge-base-ref", value: "refs/tags/main" },
  { name: "invalid local ref", property: "t3-merge-base-ref", value: "refs/heads/bad..name" },
] as const)("names invalid branch configuration: $name", ({ property, value }) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const key = `branch.feature.${property}`;
    yield* driver.execute({
      operation: "test.invalidBase",
      cwd: fixture.project,
      args: ["config", "--local", key, value],
    });
    const error = yield* Effect.flip(queueRelease(fixture));
    expect(error).toMatchObject({ _tag: "GitCommandError", detail: expect.stringContaining(key) });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["empty", "multiple"] as const)("rejects %s branch base configuration", (mode) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const command = (value: string) =>
      driver.execute({
        operation: "test.setBase",
        cwd: fixture.project,
        args: ["config", "--local", "--add", "branch.feature.t3-merge-base", value],
      });
    yield* command(mode === "empty" ? "" : "main");
    if (mode === "multiple") yield* command("other");
    const error = yield* Effect.flip(queueRelease(fixture));
    expect(error).toMatchObject({
      _tag: "GitCommandError",
      detail: expect.stringContaining("exactly one nonempty value"),
    });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["saved cache", "installed dependency", "setup proof"] as const)(
  "keeps an interrupted removal claimed after losing its %s",
  (lost) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, admin, modules } = fixture;
      const cache = path.join(modules, ".vite-temp");
      if (lost === "saved cache") {
        yield* fs.makeDirectory(cache);
        yield* fs.writeFileString(path.join(cache, "private.txt"), "local build contents");
      }
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      const verify = recoverInterruptedWorktree(checkout, project, "feature", {
        original: { ...request, backupDirectory },
      });
      yield* verify;
      if (lost === "saved cache") yield* fs.remove(cache, { recursive: true });
      else if (lost === "installed dependency")
        yield* fs.remove(path.join(modules, "installed.js"));
      else yield* fs.remove(path.join(admin, setupProofName));
      expect(yield* Effect.isFailure(verify)).toBe(true);
      expect((yield* store.getWorkspace(checkout))?.releaseStage).toBe("releasing");
      if (request.savedFiles) {
        expect(
          yield* fs.readFileString(
            path.join(request.savedFiles, "node_modules/.vite-temp/private.txt"),
          ),
        ).toBe("local build contents");
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["index.lock", "index.t3-refresh.lock", "locked"] as const)(
  "refuses an interrupted removal while another process holds %s",
  (lock) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, admin, git } = fixture;
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      const verify = recoverInterruptedWorktree(checkout, project, "feature", {
        original: { ...request, backupDirectory },
      });
      yield* verify;
      if (lock === "locked") yield* git(project, "worktree", "lock", checkout);
      else yield* fs.writeFileString(path.join(admin, lock), "");
      expect(yield* Effect.flip(verify)).toMatchObject({
        detail: "The restored checkout is locked.",
      });
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

// Git and the driver's own background index refresh write in the admin folder at any time.
it.live.each([
  ["accepts", "another file comes and goes beside it", undefined],
  ["refuses", "it is replaced", "The restored checkout belongs to another repository or branch."],
] as const)("%s a checkout's Git registration when, during the read, %s", ([, change, refusal]) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { path, project, checkout, admin } = fixture;
    const store = yield* WorktreeOwnershipStore;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    yield* store.setReleaseStage({
      worktreePath: checkout,
      state: "quarantined",
      releaseStage: "releasing",
    });
    const registration = path.join(admin, "gitdir");
    const other = path.join(admin, "index.t3-refresh");
    let changes = 0;
    disk.read = (call, file) => {
      if (call !== "lstat" || file !== registration || changes++ > 0) return;
      NodeFS.copyFileSync(registration, other);
      if (change === "it is replaced") NodeFS.renameSync(other, registration);
      else NodeFS.rmSync(other);
    };

    const refused = yield* recoverInterruptedWorktree(checkout, project, "feature", {
      original: {
        ...request,
        backupDirectory: path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY),
      },
    }).pipe(
      Effect.as(undefined),
      Effect.catchTags({ GitCommandError: (error) => Effect.succeed(error.detail) }),
    );

    expect(changes).toBeGreaterThan(0);
    expect(refused).toBe(refusal);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

// The driver holds the checkout's background index refresh with its copy in the admin folder.
// Both checks must wait it out: inspecting first, they would find the copy and end before it.
it.live.each(["no other lock", "index.lock"] as const)(
  "inspects a new checkout only after its background index refresh ends (%s)",
  (lock) =>
    Effect.gen(function* () {
      const held = yield* makeDriverHoldingIndexRefresh;
      const fixture = yield* sealedCheckout({ createdBy: held.driver });
      const { fs, path, project, checkout, admin } = fixture;
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      yield* held.atCopy;
      yield* Deferred.succeed(held.copyAllowed, undefined);
      yield* held.copied;
      if (lock === "index.lock") yield* fs.writeFileString(path.join(admin, lock), "");
      const check = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>();
          // Whether the held refresh's copy was still in the admin folder when each wait returned.
          const copyLeft: Array<boolean> = [];
          const fiber = yield* Effect.forkChild(
            effect.pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, {
                ...held.driver,
                awaitWorktreeIndexRefresh: (gitDir) =>
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.andThen(held.driver.awaitWorktreeIndexRefresh(gitDir)),
                    Effect.tap(() =>
                      fs.exists(path.join(admin, "index.t3-refresh")).pipe(
                        Effect.map((left) => copyLeft.push(left)),
                        Effect.orDie,
                      ),
                    ),
                  ),
              }),
            ),
          );
          const waited = yield* Effect.raceFirst(
            Deferred.await(waiting).pipe(Effect.as(true)),
            Fiber.await(fiber).pipe(Effect.as(false)),
          );
          return { fiber, waited, copyLeft };
        });
      const recovery = yield* check(
        Effect.result(
          recoverInterruptedWorktree(checkout, project, "feature", {
            original: { ...request, backupDirectory },
          }),
        ),
      );
      const holding = yield* check(releaseHold(request, project));
      expect([recovery.waited, holding.waited]).toEqual([true, true]);
      yield* Deferred.succeed(held.finish, undefined);
      const recovered = yield* Fiber.join(recovery.fiber);
      const hold = yield* Fiber.join(holding.fiber);
      // Neither check went on to read the admin folder before the refresh ended.
      expect([recovery.copyLeft[0], holding.copyLeft[0]]).toEqual([false, false]);
      if (lock === "index.lock") {
        expect(recovered).toMatchObject({
          failure: { detail: "The restored checkout is locked." },
        });
        expect(hold).toContain("index.lock");
        // The refresh never takes over or removes a lock another process holds.
        expect(yield* fs.exists(path.join(admin, lock))).toBe(true);
      } else {
        expect(recovered).toMatchObject({ _tag: "Success" });
        expect(hold).toBeNull();
      }
      expect(
        (yield* fs.readDirectory(admin)).filter((name) => name.includes("t3-refresh")),
      ).toEqual([]);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

/** A queued release whose build output and package caches Git ignores. */
const checkoutWithBuildFiles = () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout({ longRoot: true });
    const { fs, path, checkout, modules } = fixture;
    const generated = path.join(checkout, "dist");
    yield* fs.makeDirectory(generated, { mode: 0o750 });
    // Two entries make APFS report a three-digit directory size, padding ls's provenance column.
    yield* fs.writeFileString(path.join(generated, "bundle.js"), "generated");
    yield* fs.writeFileString(
      path.join(generated, "private.txt"),
      "user data in generated directory",
    );
    const cache = path.join(modules, ".vite-temp");
    yield* fs.makeDirectory(cache);
    yield* fs.writeFileString(path.join(cache, "private.txt"), "user data in dependency cache");
    const astro = path.join(modules, ".astro");
    yield* fs.makeDirectory(astro);
    yield* fs.writeFileString(path.join(astro, "data-store.json"), "generated Astro data");
    const release = yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(release.savedFiles).toBeTruthy();
    return { ...fixture, generated, cache, release, request, saved: release.savedFiles! };
  });

it.live("retains unknown ignored build files without relinking installed dependencies", () =>
  Effect.gen(function* () {
    const { fs, path, project, admin, request, saved } = yield* checkoutWithBuildFiles();
    // Windows reports allocation too, but a sparse-free fixture cannot pin its value.
    if (!isWindowsHost) expect(request.savedAllocatedBytes).toBeGreaterThan(0);
    expect(yield* fs.readFileString(path.join(saved, "dist/private.txt"))).toBe(
      "user data in generated directory",
    );
    expect(yield* fs.readFileString(path.join(saved, "node_modules/.vite-temp/private.txt"))).toBe(
      "user data in dependency cache",
    );
    expect(yield* fs.readFileString(path.join(saved, "node_modules/.astro/data-store.json"))).toBe(
      "generated Astro data",
    );
    expect(yield* fs.exists(path.join(saved, "node_modules/installed.js"))).toBe(false);
    expect(yield* fs.exists(path.join(saved, ".env"))).toBe(false);
    yield* fs.makeDirectory(path.join(admin, "refs"), { recursive: true });
    expect(yield* releaseHold(request, project)).toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds ignored files that changed after the release was queued", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const { fs, path, project, checkout, modules, cache, request, saved } =
      yield* checkoutWithBuildFiles();
    const lateCache = path.join(modules, ".vite");
    yield* fs.makeDirectory(lateCache);
    const missingCopy = yield* releaseHold(request, project);
    expect(missingCopy).toMatch(ignoredHold);
    expect(missingCopy).toContain('"node_modules/.vite"');
    expect(missingCopy).not.toContain(saved);
    expect(missingCopy).not.toContain(checkout);
    yield* Effect.promise(() => NodeFSP.rmdir(lateCache));
    const lateChange = path.join(cache, "created-after-request.txt");
    yield* fs.writeFileString(lateChange, "new local data");
    expect(yield* releaseHold(request, project)).toMatch(ignoredHold);
    expect(yield* fs.readFileString(lateChange)).toBe("new local data");
    yield* fs.remove(lateChange);
    // Windows keeps its extra data in alternate streams, which the setup scenarios cover.
    if (!isWindowsHost) {
      yield* Effect.promise(() =>
        platform === "darwin"
          ? runFile("/usr/bin/xattr", ["-w", "com.example.codeship", "private data", cache])
          : runFile("python3", [
              "-c",
              "import os, sys; os.setxattr(sys.argv[1], 'user.codeship', b'private data')",
              cache,
            ]),
      );
      expect(yield* releaseHold(request, project)).toMatch(metadataHold);
      yield* Effect.promise(() =>
        platform === "darwin"
          ? runFile("/usr/bin/xattr", ["-d", "com.example.codeship", cache])
          : runFile("python3", [
              "-c",
              "import os, sys; os.removexattr(sys.argv[1], 'user.codeship')",
              cache,
            ]),
      );
    }
    if (platform === "darwin") {
      const savedCache = path.join(saved, "node_modules/.vite-temp");
      const { stdout: attributes } = yield* Effect.promise(() =>
        runFile("/usr/bin/xattr", [cache]),
      );
      if (attributes.split("\n").includes("com.apple.provenance")) {
        const stamp = (directory: string) =>
          runFile("/usr/bin/xattr", ["-px", "com.apple.provenance", directory]);
        const [sourceStamp, savedStamp] = yield* Effect.promise(() =>
          Promise.all([stamp(cache), stamp(savedCache)]),
        );
        expect(savedStamp.stdout).toBe(sourceStamp.stdout);
      }
      const acl = "everyone allow readattr";
      // Select Apple's chmod even when the package runner supplies a portable binary.
      const changeAcl = (operation: string) =>
        runFile("/usr/bin/python3", [
          "-I",
          "-c",
          "import os, sys; os.execv('/bin/chmod', ['chmod', *sys.argv[1:]])",
          operation,
          acl,
          savedCache,
        ]);
      yield* Effect.promise(() => changeAcl("+a"));
      expect(yield* releaseHold(request, project)).toMatch(metadataHold);
      yield* Effect.promise(() => changeAcl("-a"));
    }
    expect(yield* releaseHold(request, project)).toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a commit message no commit kept and refs only this checkout has", () =>
  Effect.gen(function* () {
    const { fs, path, project, admin, head, request } = yield* queuedCheckout();
    const editMessage = path.join(admin, "COMMIT_EDITMSG");
    yield* fs.writeFileString(editMessage, "\0".repeat(95));
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* fs.writeFileString(editMessage, "a message no commit kept\n");
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains an unpreserved commit message",
    );
    yield* fs.remove(editMessage);
    const privateRefs = path.join(admin, "refs/worktree");
    yield* fs.makeDirectory(privateRefs, { recursive: true });
    yield* fs.writeFileString(path.join(privateRefs, "local-work"), head + "\n");
    expect(yield* releaseHold(request, project)).toBe("worktree has private refs");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)("releases a checkout whose index Git split", () =>
  Effect.gen(function* () {
    const { git, checkout, project, request } = yield* queuedCheckout();
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* git(checkout, "update-index", "--split-index");
    expect(yield* releaseHold(request, project)).toBeNull();
    const fs = yield* FileSystem.FileSystem;
    const admin = (yield* git(checkout, "rev-parse", "--absolute-git-dir")).trim();
    const fake = "sharedindex." + "a".repeat(40);
    yield* fs.writeFileString(`${admin}/${fake}`, "only copy");
    expect(yield* releaseHold(request, project)).toContain(fake);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("lists each release's backup with its owner and an unowned folder without one", () =>
  Effect.gen(function* () {
    const fixture = yield* checkoutWithBuildFiles();
    const { fs, path, root, checkout, generated, release, saved } = fixture;
    const store = yield* WorktreeOwnershipStore;
    yield* store.withdrawRelease({ worktreePath: checkout });
    yield* fs.writeFileString(path.join(generated, "second.txt"), "second release contents");
    const second = yield* queueRelease(fixture, "finished-again");
    yield* store.withdrawRelease({ worktreePath: checkout });
    const state = path.join(root, "state");
    const orphan = path.join(path.dirname(saved), "saved-orphan");
    yield* fs.makeDirectory(orphan);
    const inventory = yield* listWorktreeBackups(state);
    for (const [backup, runId] of [
      [release, "finished"],
      [second, "finished-again"],
    ] as const) {
      expect(inventory.find((entry) => entry.savedFiles === backup.savedFiles)).toMatchObject({
        threadId: "thread",
        runId,
        worktreePath: checkout,
        savedFiles: backup.savedFiles,
        savedAllocatedBytes: backup.savedAllocatedBytes,
      });
    }
    expect(inventory.find((entry) => entry.savedFiles === orphan)).toMatchObject({
      threadId: null,
      runId: null,
      savedAllocatedBytes: null,
    });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["before", "after"] as const)(
  "verifies a setup marker when all idle dependencies expired %s queueing",
  (when) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, modules } = fixture;
      if (when === "after") yield* queueRelease(fixture);
      yield* fs.remove(modules, { recursive: true });
      if (when === "before") yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      expect(request.requiresSetupProof).toBe(true);
      expect(request.savedFiles).toBeUndefined();
      expect(yield* releaseHold(request, project)).toBeNull();

      yield* fs.makeDirectory(modules);
      const draft = path.join(modules, "draft");
      yield* fs.writeFileString(draft, "preserve");
      expect(yield* releaseHold(request, project)).not.toBeNull();
      expect(yield* fs.readFileString(draft)).toBe("preserve");
      yield* fs.remove(modules, { recursive: true });
      yield* fs.writeFileString(path.join(checkout, ".t3/setup-done"), "changed");
      expect(yield* releaseHold(request, project)).not.toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("releases a delivered commit made after setup when idle dependencies expire", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, checkout, modules, git, head } = fixture;
    yield* fs.writeFileString(path.join(checkout, "work.txt"), "delivered");
    yield* git(checkout, "add", "work.txt");
    const commit = (subject: string) =>
      git(
        checkout,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        subject,
      );
    yield* commit("delivered work");
    yield* git(project, "merge", "--ff-only", "feature");
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(request.head).not.toBe(head);
    expect(request.requiresSetupProof).toBe(true);
    yield* fs.remove(modules, { recursive: true });
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* fs.makeDirectory(modules);
    expect(yield* releaseHold(request, project)).not.toBeNull();
    yield* fs.remove(modules, { recursive: true });
    yield* commit("later work");
    expect(yield* releaseHold(request, project)).not.toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

type SavedKind = "cache" | "cache and dist" | "copied cache and dist" | "dist";

/**
 * A queued release whose installed packages are gone and whose saved files are `kind`. Each check
 * of it starts about 20 Git processes and a stalled Windows runner takes seconds over each start,
 * so every test below makes a few checks instead of one test making them all (AB#10626).
 */
const idleSavedCheckout = (kind: SavedKind) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, checkout, modules } = fixture;
    const cache = "node_modules/.vite/private.txt";
    const output = "dist/out.js";
    const files = kind === "cache" ? [cache] : kind === "dist" ? [output] : [cache, output];
    for (const name of files) {
      yield* fs.makeDirectory(path.dirname(path.join(checkout, name)), { recursive: true });
      yield* fs.writeFileString(path.join(checkout, name), "preserve");
    }
    if (kind === "copied cache and dist") {
      yield* fs.remove(path.join(checkout, output));
      yield* fs.link(path.join(checkout, cache), path.join(checkout, output));
      yield* queueRelease(fixture).pipe(
        Effect.provideService(BackupLinks, { limit: async () => 2n, link: NodeFSP.link }),
      );
    } else yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    if (kind === "copied cache and dist")
      expect(
        request.savedCopiesV1?.some(
          (copy) => copy.names.includes(cache) && copy.names.includes(output),
        ),
      ).toBe(true);
    expect(request.savedSetupExtras).toBe(true);
    expect(request.savedFiles).toBeDefined();
    yield* fs.remove(modules, { recursive: true });
    const store = yield* WorktreeOwnershipStore;
    yield* store.setReleaseStage({
      worktreePath: checkout,
      state: "quarantined",
      releaseStage: "releasing",
    });
    const recover = recoverInterruptedWorktree(checkout, project, "feature", {
      original: {
        ...request,
        backupDirectory: path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY),
      },
    });
    const saved = files.map((name) => path.join(request.savedFiles!, name));
    return { ...fixture, request, saved, recover };
  });

it.live.each(["cache", "cache and dist", "copied cache and dist", "dist"] as const)(
  "verifies saved %s on release and recovery after idle packages disappear",
  (kind) =>
    Effect.gen(function* () {
      const { fs, project, request, saved, recover } = yield* idleSavedCheckout(kind);
      expect(request.savedSetupCaches?.roots).toEqual(
        kind === "dist" ? undefined : ["node_modules/.vite"],
      );
      expect(yield* releaseHold(request, project)).toBeNull();
      yield* recover;
      for (const file of saved) expect(yield* fs.readFileString(file)).toBe("preserve");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

// Without the list, `cache` has nothing left to compare. `cache and dist` still has `dist`, so only
// the unlisted cache folder in the backup holds it.
it.live.each(["cache", "cache and dist"] as const)(
  "holds a saved %s whose recorded setup caches are missing or not the saved ones",
  (kind) =>
    Effect.gen(function* () {
      const { project, request } = yield* idleSavedCheckout(kind);
      expect(yield* releaseHold(request, project)).toBeNull();
      const { savedSetupCaches, ...legacy } = request;
      expect(yield* releaseHold(legacy, project)).not.toBeNull();
      for (const roots of [["../outside"], ["node_modules/.vite", "node_modules/.vite"]]) {
        expect(
          yield* releaseHold(
            { ...request, savedSetupCaches: { roots, digest: savedSetupCaches!.digest } },
            project,
          ),
        ).not.toBeNull();
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

// The late file goes to `dist`: a folder the backup has for `dist` and every kind with both, and one
// it does not have for `cache`.
it.live.each(["cache", "dist"] as const)(
  "holds work added after saving %s until it is gone",
  (kind) =>
    Effect.gen(function* () {
      const { fs, path, project, checkout, request, recover } = yield* idleSavedCheckout(kind);
      const late = path.join(checkout, "dist/late.txt");
      yield* fs.makeDirectory(path.dirname(late), { recursive: true });
      yield* fs.writeFileString(late, "new work");
      expect(yield* releaseHold(request, project)).not.toBeNull();
      expect(yield* Effect.isFailure(recover)).toBe(true);
      expect(yield* fs.readFileString(late)).toBe("new work");
      yield* fs.remove(late);
      if (kind === "cache") yield* fs.remove(path.dirname(late), { recursive: true });
      yield* recover;
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

// The damaged file is the cache where there is one, so its digest holds `cache` and every kind with
// both, and the comparison with the original holds `dist`.
it.live.each(
  (["cache", "dist"] as const).flatMap((kind) =>
    (["lost", "replaced"] as const).map((damage) => ({ kind, damage })),
  ),
)("holds a checkout whose saved $kind was $damage", ({ kind, damage }) =>
  Effect.gen(function* () {
    const { fs, project, request, saved, recover } = yield* idleSavedCheckout(kind);
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* fs.remove(saved[0]!);
    if (damage === "replaced") yield* fs.writeFileString(saved[0]!, "replaced");
    expect(yield* releaseHold(request, project)).not.toBeNull();
    expect(yield* Effect.isFailure(recover)).toBe(true);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("retains a checkout if the release never verified the setup before idle cleanup", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, checkout, modules } = fixture;
    const draft = path.join(modules, "installed.js");
    yield* fs.writeFileString(draft, "unknown contents");
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(request.requiresSetupProof).toBeUndefined();
    yield* fs.remove(modules, { recursive: true });
    expect(yield* releaseHold(request, project)).not.toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each([true, false])(
  "rechecks the original setup on interrupted release after idle cleanup (verified %s)",
  (verified) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, modules } = fixture;
      if (!verified) yield* fs.writeFileString(path.join(modules, "installed.js"), "unknown");
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      const store = yield* WorktreeOwnershipStore;
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      yield* fs.remove(modules, { recursive: true });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      const verify = recoverInterruptedWorktree(checkout, project, "feature", {
        original: { ...request, backupDirectory },
      });
      expect(yield* Effect.isSuccess(verify)).toBe(verified);
      yield* fs.makeDirectory(modules);
      yield* fs.writeFileString(path.join(modules, "draft"), "keep");
      expect(yield* Effect.isFailure(verify)).toBe(true);
      expect(yield* fs.readFileString(path.join(modules, "draft"))).toBe("keep");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "keeps a local file replacing a setup link after idle dependencies expired",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, modules } = fixture;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* fs.remove(modules, { recursive: true });
      const link = path.join(checkout, ".env");
      yield* fs.remove(link);
      yield* fs.writeFileString(link, "local");
      expect(yield* releaseHold(request, project)).not.toBeNull();
      expect(yield* fs.readFileString(link)).toBe("local");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds an original installed file that the owner changed after setup", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, modules, checkout } = fixture;
    yield* fs.writeFileString(path.join(modules, "installed.js"), "edited by the owner");
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* releaseHold(request, project)).toBe(
      "standard setup output changed or could not be verified",
    );
    expect(yield* fs.readFileString(path.join(modules, "installed.js"))).toBe(
      "edited by the owner",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a checkout whose dependencies were installed in place", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout({ inPlace: true });
    const { fs, path, project, modules, checkout } = fixture;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(request.savedSetupExtras).toBeFalsy();
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains tracked, untracked or ignored local data",
    );
    expect(yield* fs.readFileString(path.join(modules, "installed.js"))).toBe("package contents");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "workspacePathOverlaps fails closed on dangling links while allowing external ENOTDIR paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-path-overlaps-" });
      const stage = path.join(base, "stage");
      const external = path.join(base, "external");
      const externalFile = path.join(external, "plain.txt");
      const stageAlias = path.join(base, "stage-alias");
      const danglingAlias = path.join(base, "dangling-alias");
      yield* fs.makeDirectory(stage);
      yield* fs.makeDirectory(external);
      yield* fs.writeFileString(externalFile, "data");
      yield* linkDirectory(stage, stageAlias);
      yield* linkDirectory(path.join(base, "does-not-exist"), danglingAlias);

      expect(yield* workspacePathOverlaps(stage, stage)).toBe(true);
      expect(yield* workspacePathOverlaps(stage, path.join(stage, "nested", "missing"))).toBe(true);
      expect(yield* workspacePathOverlaps(stage, stageAlias)).toBe(true);
      expect(yield* workspacePathOverlaps(stage, path.join(stageAlias, "missing"))).toBe(true);
      expect(yield* workspacePathOverlaps(stage, external)).toBe(false);
      expect(yield* workspacePathOverlaps(stage, path.join(external, "missing", "dir"))).toBe(
        false,
      );
      expect(yield* workspacePathOverlaps(stage, path.join(externalFile, "child"))).toBe(false);
      expect(yield* workspacePathOverlaps(stage, danglingAlias)).toBe(true);
      expect(yield* workspacePathOverlaps(stage, path.join(danglingAlias, "child"))).toBe(true);
      expect(yield* workspacePathOverlaps(stage, "relative/path")).toBe(true);
      expect(yield* workspacePathOverlaps(stage, "")).toBe(true);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

const familyOwnerId = ThreadId.make("owner");
const familyOwnerRunId = "run:owner:1";

// The projection rows observeFamily reads for threads sharing one checkout; the owner has a run.
const checkoutFamilyDatabase = (fixture: { root: string; checkout: string }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dbPath = NodePath.join(fixture.root, "statev2.sqlite");
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(RELEASE_PROJECTION_TABLES_SQL);
      const insertThread = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, deleted_at, payload_json) VALUES (?, ?, NULL, ?)`,
      );
      const insertRun = db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status) VALUES (?, ?, 1, 'completed')`,
      );
      const insertSubagent = db.prepare(
        `INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, child_thread_id, origin, status, completed_at, updated_at) VALUES (?, ?, ?, ?, 'provider_native', ?, ?, ?)`,
      );
      const depths = new Map<string, number>();
      const addThread = (threadId: string, parentThreadId: string | null) => {
        const depth = parentThreadId === null ? 0 : (depths.get(parentThreadId) ?? 0) + 1;
        depths.set(threadId, depth);
        insertThread.run(
          threadId,
          ProjectId.make("project-1"),
          JSON.stringify({
            worktreePath: fixture.checkout,
            branch: "feature",
            lineage: {
              rootThreadId: familyOwnerId,
              parentThreadId,
              relationshipToParent: parentThreadId === null ? null : "subagent",
              depth,
              sideChat: false,
            },
          }),
        );
      };
      const addRun = (runId: string, threadId: string) => insertRun.run(runId, threadId);
      const addNativeSubagent = (input: {
        subagentId: string;
        parentThreadId: string;
        parentRunId: string | null;
        childThreadId: string;
        status: string;
      }) =>
        insertSubagent.run(
          input.subagentId,
          input.parentThreadId,
          input.parentRunId,
          input.childThreadId,
          input.status,
          "2026-12-08T19:00:00.000Z",
          "2026-12-08T19:00:00.000Z",
        );
      const setStatus = (subagentId: string, status: string, completedAt: string | null) =>
        db
          .prepare(
            `UPDATE orchestration_v2_projection_subagents SET status = ?, completed_at = ? WHERE subagent_id = ?`,
          )
          .run(status, completedAt, subagentId);
      const queue = (runId = familyOwnerRunId) =>
        queueWorktreeRelease({
          stateDir: NodePath.join(fixture.root, "state"),
          dbPath,
          threadId: familyOwnerId,
          runId,
          worktreePath: fixture.checkout,
          durableRef: "refs/heads/main",
        });
      addThread(familyOwnerId, null);
      addRun(familyOwnerRunId, familyOwnerId);
      return { db, addThread, addRun, addNativeSubagent, setStatus, queue };
    }),
    ({ db }) => Effect.sync(() => db.close()),
  );

it.live(
  "queues a checkout shared with finished provider-native subagents and holds running or unrecorded ones",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const family = yield* checkoutFamilyDatabase(fixture);
      const delegateId = "delegate";
      const delegateRunId = "run:delegate:1";
      const completedNativeId = "thread:subagent:completed";
      const idleNativeId = "thread:subagent:idle";
      family.addThread(delegateId, familyOwnerId);
      family.addRun(delegateRunId, delegateId);
      family.addThread(completedNativeId, familyOwnerId);
      family.addNativeSubagent({
        subagentId: "subagent:completed",
        parentThreadId: familyOwnerId,
        parentRunId: familyOwnerRunId,
        childThreadId: completedNativeId,
        status: "completed",
      });
      family.addThread(idleNativeId, delegateId);
      family.addNativeSubagent({
        subagentId: "subagent:idle",
        parentThreadId: delegateId,
        parentRunId: delegateRunId,
        childThreadId: idleNativeId,
        status: "idle",
      });

      const store = yield* WorktreeOwnershipStore;
      yield* family.queue();
      const request = yield* readQueuedRequest(fixture.checkout);
      expect(request.family).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: completedNativeId, runId: familyOwnerRunId }),
          expect.objectContaining({ threadId: idleNativeId, runId: delegateRunId }),
        ]),
      );

      yield* store.withdrawRelease({ worktreePath: fixture.checkout });
      family.setStatus("subagent:completed", "running", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.setStatus("subagent:completed", "idle", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.db
        .prepare(`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ?`)
        .run("subagent:completed");
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "queues a checkout shared with finished nested provider-native subagents under their ancestor's run and holds unfinished or unrecorded ones",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const family = yield* checkoutFamilyDatabase(fixture);
      const workflowId = "thread:subagent:workflow";
      const criticId = "thread:subagent:critic";
      family.addThread(workflowId, familyOwnerId);
      family.addNativeSubagent({
        subagentId: "subagent:workflow",
        parentThreadId: familyOwnerId,
        parentRunId: familyOwnerRunId,
        childThreadId: workflowId,
        status: "completed",
      });
      family.addThread(criticId, workflowId);
      family.addNativeSubagent({
        subagentId: "subagent:critic",
        parentThreadId: workflowId,
        parentRunId: null,
        childThreadId: criticId,
        status: "completed",
      });

      const store = yield* WorktreeOwnershipStore;
      yield* family.queue();
      const request = yield* readQueuedRequest(fixture.checkout);
      expect(request.family).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: workflowId, runId: familyOwnerRunId }),
          expect.objectContaining({ threadId: criticId, runId: familyOwnerRunId }),
        ]),
      );

      yield* store.withdrawRelease({ worktreePath: fixture.checkout });
      family.setStatus("subagent:critic", "running", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.setStatus("subagent:critic", "completed", "2026-12-08T19:00:00.000Z");
      family.setStatus("subagent:workflow", "running", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.setStatus("subagent:workflow", "completed", "2026-12-08T19:00:00.000Z");
      family.addRun("run:workflow:1", workflowId);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["alone", "with a helper", "of a helper"] as const)(
  "refuses to release a cut-off run while its thread is open, and queues it once settled (%s)",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const family = yield* checkoutFamilyDatabase(fixture);
      if (kind !== "alone") {
        family.addThread("helper", familyOwnerId);
        family.addRun("run:helper:1", "helper");
      }
      const [cutId, cutRun] =
        kind === "of a helper" ? ["helper", "run:helper:1"] : [familyOwnerId, familyOwnerRunId];
      const record = (payload: object) =>
        family.db
          .prepare(
            `UPDATE orchestration_v2_projection_threads SET payload_json = json_patch(payload_json, ?) WHERE thread_id = ?`,
          )
          .run(JSON.stringify(payload), cutId);
      const refusal = family.queue().pipe(Effect.flip, Effect.map(failureText));
      const store = yield* WorktreeOwnershipStore;
      for (const status of ["failed", "cancelled", "interrupted"]) {
        family.db
          .prepare(
            `UPDATE orchestration_v2_projection_runs SET status = ?, completed_at = '2026-12-08T19:00:00.000Z' WHERE run_id = ?`,
          )
          .run(status, cutRun);
        const settled = {
          settledOverride: "settled",
          settledReason: "agent",
          settledAt: "2026-12-08T20:00:00.000Z",
        };
        const open = "is not settled. Settle it";
        // Settling a settled thread keeps its date and its reason.
        const again = "Un-settle it, settle it as finished";
        for (const [change, advice] of [
          [{ settledOverride: null, settledAt: null }, open],
          [{ settledOverride: "active", settledAt: null }, open],
          [{ settledAt: "2026-12-08T18:00:00.000Z" }, `was settled before that. ${again}`],
          [{ settledReason: "parked" }, `is parked, so it runs again. ${again}`],
        ] as const) {
          record({ ...settled, ...change });
          expect(yield* refusal).toContain(
            `The last run of thread ${cutId} ended ${status}, and the thread ${advice}, then release the checkout again.`,
          );
        }
        record({ ...settled, delegatedFrom: { environmentId: "launcher", threadId: "launcher" } });
        expect(yield* refusal).toContain(
          `The last run of thread ${cutId} ended ${status}, and the environment that started the thread confirms only a completed run. Send a follow-up from the thread that started it, let that run complete, then release the checkout again.`,
        );
        expect((yield* store.getWorkspace(fixture.checkout))?.requestJson ?? null).toBeNull();
        record({ ...settled, delegatedFrom: null });
        yield* family.queue();
        expect((yield* readQueuedRequest(fixture.checkout)).runId).toBe(familyOwnerRunId);
        yield* store.withdrawRelease({ worktreePath: fixture.checkout });
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["alone", "with a helper", "of a helper"] as const)(
  "releases the run a chat shows as its latest when a later message never started (%s)",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const family = yield* checkoutFamilyDatabase(fixture);
      if (kind !== "alone") {
        family.addThread("helper", familyOwnerId);
        family.addRun("run:helper:1", "helper");
      }
      const [chatId, ranRunId] =
        kind === "of a helper" ? ["helper", "run:helper:1"] : [familyOwnerId, familyOwnerRunId];
      const endedAt = "2026-12-08T19:00:00.000Z";
      family.db
        .prepare(`UPDATE orchestration_v2_projection_runs SET completed_at = ? WHERE run_id = ?`)
        .run(endedAt, ranRunId);
      family.db
        .prepare(
          `UPDATE orchestration_v2_projection_threads SET payload_json = json_patch(payload_json, ?) WHERE thread_id = ?`,
        )
        .run(
          JSON.stringify({ settledOverride: "settled", settledAt: "2026-12-08T20:00:00.000Z" }),
          chatId,
        );
      const steeredRunId = "run:steered";
      family.db
        .prepare(
          `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status) VALUES (?, ?, 2, 'cancelled')`,
        )
        .run(steeredRunId, chatId);
      const store = yield* WorktreeOwnershipStore;
      for (const [cancelledAt, latest] of [
        ["2026-12-08T18:59:59.999Z", ranRunId],
        [endedAt, ranRunId],
        ["2026-12-08T19:00:00.001Z", steeredRunId],
      ] as const) {
        family.db
          .prepare(`UPDATE orchestration_v2_projection_runs SET completed_at = ? WHERE run_id = ?`)
          .run(cancelledAt, steeredRunId);
        yield* family.queue(kind === "of a helper" ? familyOwnerRunId : latest);
        const request = yield* readQueuedRequest(fixture.checkout);
        expect(
          request.family?.find((member) => member.threadId === chatId)?.runId ?? request.runId,
        ).toBe(latest);
        yield* store.withdrawRelease({ worktreePath: fixture.checkout });
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("reports the first wrong checkout path of a thread, not the one refused soonest", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const family = yield* checkoutFamilyDatabase(fixture);
    const alias = NodePath.join(fixture.root, "alias");
    yield* linkDirectory(fixture.checkout, alias);
    // The alias is only refused once it is read from disk, and the relative path at once.
    for (const worktreePath of [alias, "relative/path"]) {
      family.addThread(worktreePath, familyOwnerId);
      family.db
        .prepare(
          `UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.worktreePath', ?1) WHERE thread_id = ?1`,
        )
        .run(worktreePath);
    }

    expect(failureText(yield* Effect.flip(family.queue()))).toContain(
      "A thread points to an alias of the checkout directory itself.",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a checkout whose runless provider-native subagents name each other as parents", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const family = yield* checkoutFamilyDatabase(fixture);
    family.addThread("thread:subagent:a", "thread:subagent:b");
    family.addThread("thread:subagent:b", "thread:subagent:a");
    family.addNativeSubagent({
      subagentId: "subagent:a",
      parentThreadId: "thread:subagent:b",
      parentRunId: null,
      childThreadId: "thread:subagent:a",
      status: "completed",
    });
    family.addNativeSubagent({
      subagentId: "subagent:b",
      parentThreadId: "thread:subagent:a",
      parentRunId: null,
      childThreadId: "thread:subagent:b",
      status: "completed",
    });

    expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each([
  "commit with rerere enabled",
  "clean merge",
  "conflicted merge with rerere enabled",
  "conflicted merge with commit.verbose=true",
  "clean rebase with rerere enabled",
  "conflicted rebase resolved with rebase --continue",
  "conflicted rebase with commit.verbose=true",
  "conflicted rebase with commit.cleanup=scissors",
  "multi-commit conflicted rebase ending with a clean pick",
] as const)("releases a worktree after Git leaves admin metadata from %s", (scenario) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, checkout, admin } = fixture;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const runGit = (
      cwd: string,
      args: readonly string[],
      options?: { readonly allowNonZeroExit?: boolean },
    ) =>
      driver.execute({
        operation: "test.worktreeRelease.gitMetadata",
        cwd,
        args: [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "core.editor=true",
          "-c",
          "commit.verbose=false",
          "-c",
          "commit.cleanup=default",
          ...args,
        ],
        env: { GIT_EDITOR: "true", LC_ALL: "C", LANGUAGE: "C" },
        ...(options?.allowNonZeroExit ? { allowNonZeroExit: true } : {}),
      });
    const commitFile = (
      cwd: string,
      fileName: string,
      contents: string,
      message: string,
      extraConfig: readonly string[] = [],
    ) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(path.join(cwd, fileName), contents);
        yield* runGit(cwd, ["add", fileName]);
        yield* runGit(cwd, [...extraConfig, "commit", "-m", message]);
      });

    let alsoDurable: readonly string[] | undefined;

    if (scenario === "commit with rerere enabled") {
      yield* commitFile(checkout, "work.txt", "rerere work\n", "rerere commit", [
        "-c",
        "rerere.enabled=true",
      ]);
      const mergeRr = path.join(admin, "MERGE_RR");
      expect(yield* fs.exists(mergeRr)).toBe(true);
      expect((yield* fs.stat(mergeRr)).size).toBe(0n);
    } else if (scenario === "clean merge") {
      yield* commitFile(project, "main.txt", "main change\n", "main change");
      yield* commitFile(checkout, "feature.txt", "feature change\n", "feature change");
      yield* runGit(checkout, ["merge", "--no-edit", "main"]);
      expect(yield* fs.readFileString(path.join(admin, "COMMIT_EDITMSG"))).toBe("feature change\n");
    } else if (
      scenario === "conflicted merge with rerere enabled" ||
      scenario === "conflicted merge with commit.verbose=true"
    ) {
      const verbose = scenario === "conflicted merge with commit.verbose=true";
      yield* commitFile(project, "shared.txt", "main version\n", "main shared");
      yield* commitFile(checkout, "shared.txt", "feature version\n", "feature shared");
      const conflict = yield* runGit(checkout, ["-c", "rerere.enabled=true", "merge", "main"], {
        allowNonZeroExit: true,
      });
      expect(conflict.exitCode).not.toBe(0);
      expect(yield* fs.exists(path.join(admin, "MERGE_HEAD"))).toBe(true);
      expect((yield* fs.stat(path.join(admin, "MERGE_RR"))).size).toBeGreaterThan(0n);
      yield* fs.writeFileString(path.join(checkout, "shared.txt"), "resolved merge\n");
      yield* runGit(checkout, ["add", "shared.txt"]);
      yield* runGit(checkout, [
        "-c",
        "rerere.enabled=true",
        ...(verbose ? ["-c", "commit.verbose=true"] : []),
        "merge",
        "--continue",
      ]);
      const mergeRr = path.join(admin, "MERGE_RR");
      expect(yield* fs.exists(mergeRr)).toBe(true);
      expect((yield* fs.stat(mergeRr)).size).toBe(0n);
      const editMsg = yield* fs.readFileString(path.join(admin, "COMMIT_EDITMSG"));
      expect(editMsg).toContain("will be ignored, and an empty message aborts the commit.");
      if (verbose) {
        expect(editMsg).toContain("------------------------ >8 ------------------------");
        expect(editMsg).toContain("diff --git ");
      }
    } else if (scenario === "clean rebase with rerere enabled") {
      yield* commitFile(project, "main.txt", "main change\n", "main change");
      yield* commitFile(checkout, "feature.txt", "feature change\n", "feature change", [
        "-c",
        "rerere.enabled=true",
      ]);
      const preRebase = (yield* runGit(checkout, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(checkout, ["-c", "rerere.enabled=true", "rebase", "main"]);
      expect(yield* fs.exists(path.join(admin, "AUTO_MERGE"))).toBe(true);
      const mergeRr = path.join(admin, "MERGE_RR");
      expect(yield* fs.exists(mergeRr)).toBe(true);
      expect((yield* fs.stat(mergeRr)).size).toBe(0n);
      const archive = "refs/archive/worktree-drafts/clean-rebase";
      yield* runGit(project, ["update-ref", archive, preRebase]);
      alsoDurable = [archive];
    } else if (
      scenario === "conflicted rebase resolved with rebase --continue" ||
      scenario === "conflicted rebase with commit.verbose=true" ||
      scenario === "conflicted rebase with commit.cleanup=scissors"
    ) {
      const verbose = scenario === "conflicted rebase with commit.verbose=true";
      const scissors = scenario === "conflicted rebase with commit.cleanup=scissors";
      yield* commitFile(project, "shared.txt", "main version\n", "main shared");
      yield* commitFile(
        checkout,
        "shared.txt",
        "feature version\n",
        scissors ? "feature shared\n\n#keep-in-scissors" : "feature shared",
        ["-c", "rerere.enabled=true"],
      );
      const preRebase = (yield* runGit(checkout, ["rev-parse", "HEAD"])).stdout.trim();
      const conflict = yield* runGit(checkout, ["-c", "rerere.enabled=true", "rebase", "main"], {
        allowNonZeroExit: true,
      });
      expect(conflict.exitCode).not.toBe(0);
      expect(yield* fs.exists(path.join(admin, "rebase-merge"))).toBe(true);
      expect((yield* fs.stat(path.join(admin, "MERGE_RR"))).size).toBeGreaterThan(0n);
      yield* fs.writeFileString(path.join(checkout, "shared.txt"), "resolved rebase\n");
      yield* runGit(checkout, ["add", "shared.txt"]);
      yield* runGit(checkout, [
        "-c",
        "rerere.enabled=true",
        ...(verbose ? ["-c", "commit.verbose=true"] : []),
        ...(scissors ? ["-c", "commit.cleanup=scissors"] : []),
        "rebase",
        "--continue",
      ]);
      const mergeRr = path.join(admin, "MERGE_RR");
      expect(yield* fs.exists(mergeRr)).toBe(true);
      expect((yield* fs.stat(mergeRr)).size).toBe(0n);
      expect(yield* fs.exists(path.join(admin, "REBASE_HEAD"))).toBe(true);
      const editMsg = yield* fs.readFileString(path.join(admin, "COMMIT_EDITMSG"));
      if (scissors) {
        expect(editMsg).toContain("------------------------ >8 ------------------------");
        expect(editMsg).not.toContain("will be ignored, and an empty message aborts the commit.");
      } else {
        expect(editMsg).toContain("will be ignored, and an empty message aborts the commit.");
      }
      if (verbose) {
        expect(editMsg).toContain("------------------------ >8 ------------------------");
        expect(editMsg).toContain("diff --git ");
      }
      const archive = "refs/archive/worktree-drafts/conflicted-rebase";
      yield* runGit(project, ["update-ref", archive, preRebase]);
      alsoDurable = [archive];
    } else {
      yield* commitFile(project, "shared.txt", "main version\n", "main shared");
      yield* commitFile(checkout, "shared.txt", "feature version\n", "first conflicted commit", [
        "-c",
        "rerere.enabled=true",
      ]);
      yield* commitFile(checkout, "second.txt", "second file\n", "second clean commit", [
        "-c",
        "rerere.enabled=true",
      ]);
      const preRebase = (yield* runGit(checkout, ["rev-parse", "HEAD"])).stdout.trim();
      const conflict = yield* runGit(checkout, ["-c", "rerere.enabled=true", "rebase", "main"], {
        allowNonZeroExit: true,
      });
      expect(conflict.exitCode).not.toBe(0);
      yield* fs.writeFileString(path.join(checkout, "shared.txt"), "resolved multi rebase\n");
      yield* runGit(checkout, ["add", "shared.txt"]);
      yield* runGit(checkout, ["-c", "rerere.enabled=true", "rebase", "--continue"]);
      expect(yield* fs.exists(path.join(admin, "AUTO_MERGE"))).toBe(true);
      const mergeRr = path.join(admin, "MERGE_RR");
      expect(yield* fs.exists(mergeRr)).toBe(true);
      expect((yield* fs.stat(mergeRr)).size).toBe(0n);
      expect(yield* fs.readFileString(path.join(admin, "COMMIT_EDITMSG"))).toContain(
        "first conflicted commit",
      );
      const archive = "refs/archive/worktree-drafts/multi-rebase";
      yield* runGit(project, ["update-ref", archive, preRebase]);
      alsoDurable = [archive];
    }

    yield* runGit(project, ["merge", "--ff-only", "feature"]);
    yield* queueRelease(fixture, "finished", alsoDurable ? { alsoDurable } : undefined);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* releaseHold(request, project)).toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["present", "missing"] as const)(
  "checks every reflog tip and commit message beyond 256 commits (%s)",
  (state) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { project, checkout, fs, path, admin, head, git } = fixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const archive = "refs/archive/history";
      yield* driver.execute({
        cwd: project,
        operation: "test.importHistory",
        args: ["fast-import", "--quiet"],
        stdin: Array.from({ length: 300 }, (_, index) => {
          const message = `draft ${index}\n`;
          return [
            `commit ${archive}`,
            `committer Test <test@example.invalid> ${index + 1} +0000`,
            `data ${message.length}`,
            message,
            ...(index === 0 ? [`from ${head}`] : []),
            "",
          ].join("\n");
        }).join("\n"),
      });
      const commits = (yield* git(project, "rev-list", "--reverse", archive, "^" + head)).split(
        "\n",
      );
      expect(commits).toHaveLength(300);
      const log = path.join(admin, "logs", "HEAD");
      const line = (hash: string) =>
        `${head} ${hash} Test <test@example.invalid> 1 +0000\tcommit\n`;
      const history = commits.map(line).join("");
      yield* fs.writeFileString(log, history);
      yield* fs.writeFileString(path.join(admin, "COMMIT_EDITMSG"), "draft 299\n");
      const orphan = yield* git(
        project,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit-tree",
        "HEAD^{tree}",
        "-m",
        "unpreserved",
      );
      if (state === "missing") {
        yield* git(project, "branch", "preserved", archive);
        yield* fs.writeFileString(log, history + line(orphan));
        yield* fs.remove(checkout, { recursive: true });
        yield* driver.pruneWorktrees({ cwd: project, path: checkout });
        expect(yield* git(project, "rev-parse", "refs/archive/t3-orphaned/" + orphan)).toBe(orphan);
        expect(yield* fs.exists(admin)).toBe(false);
        return;
      }
      yield* queueRelease(fixture, "finished", { alsoDurable: [archive] });
      const request = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(request, project)).toBeNull();
      yield* fs.writeFileString(log, history + line(orphan));
      expect(yield* releaseHold(request, project)).toBe(
        "worktree has commits outside the durable ref",
      );
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a reflog directory replaced during history inspection", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, checkout, admin, root } = fixture;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    const logs = path.join(admin, "logs");
    const backup = path.join(root, "old-logs");
    let swapped = false;
    const hold = yield* releaseHold(request, project).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (dir, options) =>
          fs.readDirectory(dir, options).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (dir !== logs || swapped) return;
                swapped = true;
                yield* fs.rename(logs, backup);
                yield* fs.makeDirectory(logs);
                yield* fs.copyFile(path.join(backup, "HEAD"), path.join(logs, "HEAD"));
              }),
            ),
          ),
      }),
    );
    expect(swapped).toBe(true);
    expect(hold).not.toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("preserves gc.log diagnostics before releasing and holds a changed log", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, checkout, admin } = fixture;
    const log = path.join(admin, "gc.log");
    const message = "warning: unreachable loose objects\n";
    yield* fs.writeFileString(log, message);
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* releaseHold(request, project)).toBeNull();
    const common = path.join(project, ".git");
    const copy = (yield* fs.readDirectory(common)).find((file) =>
      file.startsWith("t3-worktree-gc-"),
    );
    expect(yield* fs.readFileString(path.join(common, copy!))).toBe(message);
    yield* fs.writeFileString(log, "different diagnostics\n");
    expect(yield* releaseHold(request, project)).not.toBeNull();
    expect(yield* fs.readFileString(path.join(common, copy!))).toBe(message);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a non-empty MERGE_RR", () =>
  Effect.gen(function* () {
    const { fs, path, project, admin, request } = yield* queuedCheckout();
    expect(yield* releaseHold(request, project)).toBeNull();

    const mergeRr = path.join(admin, "MERGE_RR");
    yield* fs.writeFileString(mergeRr, `${"a".repeat(40)}\tshared.txt\0`);
    expect(yield* releaseHold(request, project)).toBe(
      "worktree metadata MERGE_RR requires its owner",
    );
    yield* fs.remove(mergeRr);

    yield* fs.makeDirectory(mergeRr);
    expect(yield* releaseHold(request, project)).toBe(
      "worktree metadata MERGE_RR requires its owner",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds active merge/rebase metadata", () =>
  Effect.gen(function* () {
    const { fs, path, project, admin, head, request } = yield* queuedCheckout();
    expect(yield* releaseHold(request, project)).toBeNull();

    for (const fileName of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE"] as const) {
      const marker = path.join(admin, fileName);
      yield* fs.writeFileString(marker, fileName === "MERGE_HEAD" ? `${head}\n` : "");
      expect(yield* releaseHold(request, project)).toBe(
        `worktree metadata ${fileName} requires its owner`,
      );
      yield* fs.remove(marker);
    }

    for (const dirName of ["rebase-merge", "rebase-apply"] as const) {
      const dir = path.join(admin, dirName);
      yield* fs.makeDirectory(dir);
      expect(yield* releaseHold(request, project)).toBe(
        `worktree metadata ${dirName} requires its owner`,
      );
      yield* fs.remove(dir, { recursive: true });
    }
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds an invalid REBASE_HEAD and one that names an unpreserved commit", () =>
  Effect.gen(function* () {
    const { fs, path, project, checkout, admin, head, git, request } = yield* queuedCheckout();
    const rebaseHead = path.join(admin, "REBASE_HEAD");
    const tree = yield* git(checkout, "rev-parse", "HEAD^{tree}");
    for (const badContent of [`${tree}\n`, head, "ref: refs/heads/main\n", `${"0".repeat(40)}\n`]) {
      yield* fs.writeFileString(rebaseHead, badContent);
      expect(yield* releaseHold(request, project)).toBe("worktree history could not be inspected");
    }
    yield* fs.writeFileString(rebaseHead, `${head}\n`);
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* fs.remove(rebaseHead);

    // An unpreserved commit named only by REBASE_HEAD still holds release.
    const unpreserved = yield* git(
      checkout,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit-tree",
      tree,
      "-m",
      "unpreserved rebase tip",
    );
    yield* fs.writeFileString(rebaseHead, `${unpreserved}\n`);
    expect(yield* releaseHold(request, project)).toBe(
      "worktree has commits outside the durable ref",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds commit message drafts that are unpreserved, not UTF-8 or too large to inspect", () =>
  Effect.gen(function* () {
    const { fs, path, project, admin, request } = yield* queuedCheckout();
    // A comment-line or bare scissors-line draft without Git's template advice must stay held.
    const editMessage = path.join(admin, "COMMIT_EDITMSG");
    yield* fs.writeFileString(editMessage, "base\n\n#1234 unpreserved note\n");
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains an unpreserved commit message",
    );
    yield* fs.writeFileString(
      editMessage,
      "base\n\n# ------------------------ >8 ------------------------\nunpreserved note\n",
    );
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains an unpreserved commit message",
    );

    // Invalid UTF-8 bytes in COMMIT_EDITMSG stay held.
    yield* fs.writeFile(editMessage, new Uint8Array([0x62, 0x61, 0x73, 0x65, 0xff, 0x0a]));
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains an unpreserved commit message",
    );

    // Oversized COMMIT_EDITMSG holds with the inspection limit reason.
    yield* fs.writeFile(editMessage, new Uint8Array(4 * 1024 * 1024 + 1));
    expect(yield* releaseHold(request, project)).toBe("worktree metadata exceeds inspection limit");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a commented draft only when Git picks the comment prefix itself", () =>
  Effect.gen(function* () {
    const { fs, path, project, admin, git, request } = yield* queuedCheckout();
    const editMessage = path.join(admin, "COMMIT_EDITMSG");
    // core.commentChar/commentString=auto makes the commit-time comment prefix unknowable.
    yield* git(project, "config", "--local", "core.commentString", "#");
    yield* git(project, "config", "--local", "core.commentChar", "#");
    yield* fs.writeFileString(
      editMessage,
      "base\n\n# Please enter the commit message for your changes. Lines starting\n# with '#' will be ignored, and an empty message aborts the commit.\n",
    );
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* git(project, "config", "--local", "core.commentString", "auto");
    yield* git(project, "config", "--local", "core.commentChar", "auto");
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains an unpreserved commit message",
    );
    yield* git(project, "config", "--local", "--unset", "core.commentChar");
    yield* git(project, "config", "--local", "--unset", "core.commentString");
    yield* fs.remove(editMessage);
    expect(yield* releaseHold(request, project)).toBeNull();
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "holds symlinked MERGE_RR, REBASE_HEAD, and COMMIT_EDITMSG metadata files",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, root, project, checkout, admin, head } = fixture;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);

      const emptyTarget = path.join(root, "empty-target");
      yield* fs.writeFileString(emptyTarget, "");
      const mergeRr = path.join(admin, "MERGE_RR");
      yield* fs.symlink(emptyTarget, mergeRr);
      expect(yield* releaseHold(request, project)).toBe(
        "worktree metadata MERGE_RR requires its owner",
      );
      yield* fs.remove(mergeRr);

      const oidTarget = path.join(root, "oid-target");
      yield* fs.writeFileString(oidTarget, `${head}\n`);
      const rebaseHead = path.join(admin, "REBASE_HEAD");
      yield* fs.symlink(oidTarget, rebaseHead);
      expect(yield* releaseHold(request, project)).toBe(
        "worktree metadata REBASE_HEAD requires its owner",
      );
      yield* fs.remove(rebaseHead);

      const msgTarget = path.join(root, "msg-target");
      yield* fs.writeFileString(msgTarget, "base\n");
      const editMessage = path.join(admin, "COMMIT_EDITMSG");
      yield* fs.symlink(msgTarget, editMessage);
      expect(yield* releaseHold(request, project)).toBe(
        "worktree metadata COMMIT_EDITMSG requires its owner",
      );
      yield* fs.remove(editMessage);
      expect(yield* releaseHold(request, project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost || process.geteuid?.() === 0)(
  "surfaces the I/O error cause when a worktree metadata file cannot be read",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, admin } = fixture;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      const editMessage = path.join(admin, "COMMIT_EDITMSG");
      yield* fs.writeFileString(editMessage, "base\n");
      yield* fs.chmod(editMessage, 0o000);
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const hold = yield* releaseHold(request, project);
          expect(hold).toMatch(/^worktree metadata COMMIT_EDITMSG requires its owner \(.*EACCES/);
        }),
        fs.chmod(editMessage, 0o600).pipe(Effect.ignore),
      );
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "save-ignored inventory refusal names nested repository path, check, and remedy without absolute paths",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout, root } = fixture;
      const nestedRepo = path.join(checkout, ".t3", "provider-homes", "codex", ".tmp", "plugins");
      yield* fs.makeDirectory(path.join(nestedRepo, ".git"), { recursive: true });
      const failure = yield* Effect.flip(queueRelease(fixture, "finished", { saveIgnored: true }));
      expect(failure._tag).toBe("WorktreeBackupError");
      expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(failure.message).toContain(".t3/provider-homes/codex/.tmp/plugins");
      expect(failure.message).toMatch(/nested repository/i);
      expect(failure.message).toContain("--no-save-ignored");
      expect(failure.message).not.toContain("Incomplete ignored file inventory");
      expect(failure.message).not.toContain(checkout);
      expect(failure.message).not.toContain(path.join(root, "state"));
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "save-ignored inventory refusal names specific reason when backup directory lies inside checkout",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const innerState = path.join(checkout, ".t3", "inner-state");
      yield* fs.makeDirectory(innerState, { recursive: true });
      const failure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true, stateDir: innerState }),
      );
      expect(failure._tag).toBe("WorktreeBackupError");
      expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(failure.message).toMatch(/backup directory.*inside the checkout/i);
      expect(failure.message).not.toContain("Incomplete ignored file inventory");
      expect(failure.message).not.toContain(checkout);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.runIf(isLinuxHost)(
  "save-ignored inventory refusal names the relative path and extra extended attribute on Linux without its value",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const target = path.join(checkout, "dist", "cache-dir");
      yield* fs.makeDirectory(target, { recursive: true });
      yield* Effect.promise(() =>
        runFile("python3", [
          "-c",
          "import os, sys; os.setxattr(sys.argv[1], 'user.codeship_marker', b'secret-attr-payload')",
          target,
        ]),
      );
      const failure = yield* Effect.flip(queueRelease(fixture, "finished", { saveIgnored: true }));
      expect(failure._tag).toBe("WorktreeBackupError");
      expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(failure.message).toContain("dist/cache-dir");
      expect(failure.message).toContain("user.codeship_marker");
      expect(failure.message).toMatch(/extra extended attribute/i);
      expect(failure.message).not.toContain("secret-attr-payload");
      expect(failure.message).not.toContain(checkout);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.runIf(isLinuxHost)(
  "save-ignored inventory refuses literal backslash-escape directory names with extra xattrs even beside decoded siblings",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout } = fixture;
      const decodedSibling = path.join(checkout, "dist", "usr");
      const escapedName = path.join(checkout, "dist", "\\165sr");
      yield* fs.makeDirectory(decodedSibling, { recursive: true });
      yield* fs.makeDirectory(escapedName, { recursive: true });
      yield* Effect.promise(() =>
        runFile("python3", [
          "-c",
          "import os, sys; os.setxattr(sys.argv[1], 'user.codeship_escape', b'secret-escape-val')",
          escapedName,
        ]),
      );
      const failure = yield* Effect.flip(queueRelease(fixture, "finished", { saveIgnored: true }));
      expect(failure._tag).toBe("WorktreeBackupError");
      expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(failure.message).toContain('"dist/\\\\165sr"');
      expect(failure.message).toContain("user.codeship_escape");
      expect(failure.message).not.toContain("secret-escape-val");
      expect(failure.message).not.toContain('"dist/usr"');
      expect(failure.message).not.toContain(checkout);

      // Once the literal-backslash directory's xattr is cleared, --save-ignored succeeds and passes releaseHold.
      yield* Effect.promise(() =>
        runFile("python3", [
          "-c",
          "import os, sys; os.removexattr(sys.argv[1], 'user.codeship_escape')",
          escapedName,
        ]),
      );
      const queued = yield* queueRelease(fixture, "finished", { saveIgnored: true });
      expect(queued.savedFiles).toBeTruthy();
      expect(yield* fs.exists(path.join(queued.savedFiles!, "dist", "\\165sr"))).toBe(true);
      const request = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(request, project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.runIf(isDarwinHost)(
  "save-ignored inventory refusal names the relative path and backup exclusion attribute on macOS",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const target = path.join(checkout, "dist", "cargo-target");
      yield* fs.makeDirectory(target, { recursive: true });
      yield* Effect.promise(() =>
        runFile("/usr/bin/xattr", [
          "-w",
          "com.apple.metadata:com_apple_backup_excludeItem",
          "com.apple.backupd",
          target,
        ]),
      );
      const failure = yield* Effect.flip(queueRelease(fixture, "finished", { saveIgnored: true }));
      expect(failure._tag).toBe("WorktreeBackupError");
      expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(failure.message).toContain("dist/cargo-target");
      expect(failure.message).toContain("com.apple.metadata:com_apple_backup_excludeItem");
      expect(failure.message).toMatch(/extra extended attribute/i);
      expect(failure.message).toContain("--no-save-ignored");
      expect(failure.message).not.toContain("com.apple.backupd");
      expect(failure.message).not.toContain(checkout);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "save-ignored inventory refusal attributes entry-limit overflow to the overflowing directory and leaves initial overflow unattributed",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const bigDir = path.join(checkout, "dist", "big");
      const emptyDir = path.join(checkout, "dist", "empty");
      yield* fs.makeDirectory(bigDir, { recursive: true });
      yield* fs.makeDirectory(emptyDir, { recursive: true });
      for (let i = 0; i < 6; i++) {
        yield* fs.writeFileString(path.join(bigDir, `f${i}.txt`), "data");
      }

      // Limit below the initial top-level ignored entries stays unattributed rather than blaming an arbitrary root.
      const seedFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
          Effect.provideService(WorktreeBackupInventoryLimit, 2),
        ),
      );
      expect(seedFailure._tag).toBe("WorktreeBackupError");
      expect(seedFailure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(seedFailure.message).toContain("ignored file inventory exceeded the 2-entry limit.");
      expect(seedFailure.message).not.toContain("while inspecting");
      expect(seedFailure.message).not.toContain("Incomplete ignored file inventory");
      expect(seedFailure.message).not.toContain(checkout);

      // Limit exceeded while expanding dist/big must blame dist/big, never the empty sibling dist/empty.
      const bigDirFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
          Effect.provideService(WorktreeBackupInventoryLimit, 8),
        ),
      );
      expect(bigDirFailure._tag).toBe("WorktreeBackupError");
      expect(bigDirFailure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(bigDirFailure.message).toContain(
        'ignored file inventory exceeded the 8-entry limit while inspecting "dist/big"',
      );
      expect(bigDirFailure.message).not.toContain("dist/empty");
      expect(bigDirFailure.message).not.toContain(checkout);

      // savedCacheDigest uses the same cumulative budget across multiple cache roots.
      const cacheRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-cache-budget-" }),
      );
      const cacheBig = path.join(cacheRoot, "node_modules", ".cache");
      const cacheEmpty = path.join(cacheRoot, "node_modules", ".vite");
      const cacheThird = path.join(cacheRoot, "node_modules", ".turbo");
      yield* fs.makeDirectory(cacheBig, { recursive: true });
      yield* fs.makeDirectory(cacheEmpty, { recursive: true });
      yield* fs.makeDirectory(cacheThird, { recursive: true });
      for (let i = 0; i < 5; i++) {
        yield* fs.writeFileString(path.join(cacheBig, `c${i}.txt`), "cached");
      }

      const seedCacheError = yield* Effect.promise(() =>
        savedCacheDigest(
          cacheRoot,
          ["node_modules/.cache", "node_modules/.vite", "node_modules/.turbo"],
          new AbortController().signal,
          NodeFSP.lstat,
          2,
        ).then(
          () => null,
          (error: unknown) => error,
        ),
      );
      expect(seedCacheError).toMatchObject({ safeReason: "Saved cache exceeds entry limit" });
      expect(isWorktreeEntryError(seedCacheError)).toBe(false);

      const bigCacheError = yield* Effect.promise(() =>
        savedCacheDigest(
          cacheRoot,
          ["node_modules/.cache", "node_modules/.vite"],
          new AbortController().signal,
          NodeFSP.lstat,
          4,
        ).then(
          () => null,
          (error: unknown) => error,
        ),
      );
      expect(isWorktreeEntryError(bigCacheError)).toBe(true);
      expect(bigCacheError).toMatchObject({
        relativePath: "node_modules/.cache",
        cause: { safeReason: "Saved cache exceeds entry limit" },
      });
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "save-ignored inventory refusal names special file kind, path, and remedy",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const pipeDir = path.join(checkout, "dist", "ipc");
      yield* fs.makeDirectory(pipeDir, { recursive: true });
      const fifo = path.join(pipeDir, "sock.fifo");
      yield* Effect.promise(() => runFile("mkfifo", [fifo]));
      const failure = yield* Effect.flip(queueRelease(fixture, "finished", { saveIgnored: true }));
      expect(failure._tag).toBe("WorktreeBackupError");
      expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
      expect(failure.message).toContain("dist/ipc/sock.fifo");
      expect(failure.message).toMatch(/special file \(FIFO\)/i);
      expect(failure.message).not.toContain(checkout);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "save-ignored inventory refusal names directory permissions mismatch and path",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const sticky = path.join(checkout, "dist", "sticky-dir");
      yield* fs.makeDirectory(sticky, { recursive: true });
      yield* fs.chmod(sticky, 0o1755);
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const failure = yield* Effect.flip(
            queueRelease(fixture, "finished", { saveIgnored: true }),
          );
          expect(failure._tag).toBe("WorktreeBackupError");
          expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
          expect(failure.message).toContain("dist/sticky-dir");
          expect(failure.message).toMatch(/directory permissions 1755/i);
          expect(failure.message).toContain("mode 0755 via chmod");
          expect(failure.message).not.toContain('chmod 0755 "dist/sticky-dir"');
          expect(failure.message).not.toContain(checkout);
        }),
        fs.chmod(sticky, 0o755).pipe(Effect.ignore),
      );
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "annotates active trace spans with refusal check and relative path without file contents",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout } = fixture;
      const nested = path.join(checkout, "dist", "subrepo");
      yield* fs.makeDirectory(path.join(nested, ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(nested, "secret.txt"), "top-secret-file-body");
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const failure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
          Effect.provideService(Tracer.Tracer, tracer),
        ),
      );
      expect(failure._tag).toBe("WorktreeBackupError");
      const inventorySpan = spans.find((span) => span.name === "WorktreeRelease.inspectIgnored");
      expect(inventorySpan?.attributes.get("worktreeRelease.refusal.operation")).toBe("inventory");
      expect(inventorySpan?.attributes.get("worktreeRelease.refusal.check")).toBe(
        "nested-repository",
      );
      expect(inventorySpan?.attributes.get("worktreeRelease.refusal.path")).toBe('"dist/subrepo"');
      for (const span of spans) {
        for (const value of span.attributes.values()) {
          expect(String(value)).not.toContain("top-secret-file-body");
        }
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

/** Refuses a release and returns what its user, its trace and its log get to see. */
const refusedRelease = (
  fixture: Parameters<typeof queueRelease>[0],
  links: typeof BackupLinks.Service,
) =>
  Effect.gen(function* () {
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const logged: string[] = [];
    const failure = yield* Effect.flip(
      queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
        Effect.provideService(BackupLinks, links),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provide(
          Logger.layer(
            [
              Logger.make(({ message }) => {
                logged.push(JSON.stringify(message));
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      ),
    );
    const span = spans.findLast(({ attributes }) =>
      attributes.has("worktreeRelease.refusal.check"),
    );
    const refusal = (key: string) => span?.attributes.get(`worktreeRelease.refusal.${key}`);
    return {
      tag: failure._tag,
      message: failure.message,
      span: { operation: refusal("operation"), check: refusal("check"), path: refusal("path") },
      retained: logged.filter((entry) => entry.includes("Retained unpublished worktree backup")),
    };
  });

const couldNotInspect = "Could not safely inspect all ignored files: ";
const couldNotSave = "Could not preserve ignored files by hard link or independent copy: ";
const savedFileSpan = { operation: "capture", check: "file-backup", path: '"dist/bundle.js"' };
const verifiedCopySpan = {
  operation: "verification",
  check: "independent-copy",
  path: '"dist/bundle.js"',
};
const thenRetryMoved =
  "then retry release-worktree with --save-ignored (or omit --save-ignored / pass --no-save-ignored only if the remaining checkout has no ignored files outside verified setup output).";
const moveThenRetry = `or move it outside the checkout, ${thenRetryMoved}`;
const retrySame = "then retry release-worktree with --save-ignored.";
const notBackedUp = (reason: string, remedy: string) =>
  `${couldNotSave}could not back up "dist/bundle.js" (${reason}). ${remedy}`;
const notVerified = (reason: string, remedy: string) =>
  `Independent backup no longer matches the original files: independent copy of "dist/bundle.js" could not be verified (${reason}). ${remedy}`;

/** Copies the bundle, as if it had no hard link left to give, and links every other file. */
const copiedBundle = ({ bundle }: { readonly bundle: string }): typeof BackupLinks.Service => ({
  limit: async () => 10n,
  link: async (source, target) => {
    if (source === bundle) throw Object.assign(new Error("EMLINK"), { code: "EMLINK" });
    return NodeFSP.link(source, target);
  },
});
/**
 * Setup links are inspected after the bundle is copied and before its copy is checked. The change
 * comes back in every release until the remedy is followed.
 */
const changedAfterCopy = (
  fixture: { readonly bundle: string },
  change: () => void | Promise<void>,
  undo: () => void | Promise<void> = () => undefined,
) => {
  let changes = true;
  const links: typeof BackupLinks.Service = {
    ...copiedBundle(fixture),
    lstat: (async (target, options) => {
      if (changes) await change();
      return NodeFSP.lstat(target, options as never);
    }) as typeof NodeFSP.lstat,
  };
  return {
    links,
    follow: () => {
      changes = false;
      return undo();
    },
  };
};

const ignoredBundle = Effect.gen(function* () {
  const fixture = yield* sealedCheckout();
  const { fs, path, checkout } = fixture;
  const bundle = path.join(checkout, "dist", "bundle.js");
  yield* fs.makeDirectory(path.dirname(bundle));
  yield* fs.writeFileString(bundle, "output");
  return { ...fixture, bundle };
});

type BundleFixture = Effect.Success<typeof ignoredBundle>;
interface SavedFileRefusal {
  readonly runs: boolean;
  /** Brings the cause about. `follow` then does what the refusal's remedy says, and no more. */
  readonly cause: (fixture: BundleFixture) => Promise<{
    readonly follow: () => unknown;
    readonly links?: typeof BackupLinks.Service;
    readonly files?: FileSystem.FileSystem;
  }>;
  readonly message: string | ((fixture: BundleFixture) => Promise<string>);
  readonly span?: Record<keyof typeof savedFileSpan, string | undefined>;
  /** The check that a kept backup failed. */
  readonly retained?: string;
}

const posix = !isWindowsHost;
const root = process.geteuid?.() === 0;
const otherGroup = (...gids: number[]) =>
  process.getgroups!().find((group) => !gids.includes(group))!;
const moveAway = (fixture: BundleFixture) => () =>
  NodeFSP.rename(fixture.bundle, NodePath.join(fixture.root, "moved.js"));
/** The system refuses to link the bundle for as long as it is there and `refuses` says so. */
const refusedLink = (
  fixture: BundleFixture,
  code: string,
  text: string,
  refuses = () => true,
): typeof BackupLinks.Service => ({
  ...copiedBundle(fixture),
  link: async (source, target) => {
    if (source !== fixture.bundle || !refuses()) return copiedBundle(fixture).link(source, target);
    throw Object.assign(new Error(`${code}: ${text}, link '${source}' -> '${String(target)}'`), {
      code,
    });
  },
});
const python = (script: string, ...args: string[]) =>
  runFile("python3", ["-I", "-S", "-c", script, ...args]);
const releaseHomeSpan = {
  operation: "inventory",
  check: "backup-directory-unavailable",
  path: undefined,
};
const releaseHome = (fixture: BundleFixture) =>
  NodePath.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);

/** A folder that the volume of the T3 home refuses to create until there is space again. */
const refusedFolder =
  (refusal: () => NodeJS.ErrnoException, isRefused: (folder: string, home: string) => boolean) =>
  async (fixture: BundleFixture) => {
    disk.refusal = (folder) => (isRefused(folder, releaseHome(fixture)) ? refusal() : undefined);
    return {
      files: FileSystem.makeNoop({
        ...fixture.fs,
        makeTempDirectory: (options) => {
          const cause = disk.refusal(
            NodePath.join(options?.directory ?? "", options?.prefix ?? ""),
          );
          return cause === undefined
            ? fixture.fs.makeTempDirectory(options)
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "makeTempDirectory",
                  cause,
                }),
              );
        },
      }),
      follow: diskHasSpace,
    };
  };
const isHome = (folder: string, home: string) => folder === home;
const isBackup = (folder: string, home: string) => folder === NodePath.join(home, "saved-");
const isBackupFolder = (folder: string, home: string) =>
  folder.startsWith(home) && NodePath.basename(folder) === "dist";
const backupFolderSpan = { operation: "inventory", check: "filesystem-error", path: '"dist"' };
/** What the inspector reports when the system fails it while it writes a copy. */
const failedCopy = (code: string, text: string) => async () => {
  inspector.failure = ({ copyTo }) =>
    copyTo === undefined
      ? undefined
      : Object.assign(new Error("Command failed: /usr/bin/python3"), {
          code: 1,
          stderr: JSON.stringify({
            file: 0,
            onSavedCopy: true,
            reason: `${code}: ${text}`,
            fix: { code },
          }),
        });
  return { follow: inspectorWorks };
};
/** What Node reports when it cannot start the inspector. */
const inspectorDoesNotStart = (code: string) => {
  inspector.failure = ({ copyTo }) =>
    copyTo === undefined
      ? undefined
      : Object.assign(new Error(`spawn /usr/bin/python3 ${code}`), { code });
};

/** The T3 home has a group that the account is not in, and the checkout has one that it is in. */
const homeOfAnotherGroup = (
  changeCheckout: (fixture: BundleFixture) => Promise<unknown>,
): SavedFileRefusal => ({
  // Elsewhere a new folder takes the account's own group.
  runs: isDarwinHost && !root && new Set(process.getgroups?.()).size > 2,
  cause: async (fixture) => {
    await changeCheckout(fixture);
    const { uid, gid } = await NodeFSP.stat(fixture.root);
    const own = process.getgid!();
    const home = releaseHome(fixture);
    await NodeFSP.mkdir(home, { recursive: true });
    await NodeFSP.chown(home, uid, otherGroup(own, gid));
    vi.spyOn(process, "getgroups").mockReturnValue([own, gid]);
    return { follow: () => runFile("/usr/bin/chgrp", [String(gid), home]) };
  },
  message: async (fixture) => {
    const { uid, gid } = await NodeFSP.stat(fixture.root);
    return `${couldNotInspect}directory owner ${uid}:${gid} on ".t3" differs from backup owner ${uid}:${(await NodeFSP.stat(releaseHome(fixture))).gid}. Change the group of the T3 home release directory to ${gid} with chgrp, or move ".t3" outside the checkout, ${thenRetryMoved}`;
  },
  span: { operation: "inventory", check: "directory-owner", path: '".t3"' },
});

const savedFileRefusals: Record<string, SavedFileRefusal> = {
  "a file the operating system refuses to link": {
    runs: true,
    // Only an administrator can make a file immutable or give it to another account.
    cause: async (fixture) => {
      let immutable = true;
      return {
        links: refusedLink(fixture, "EPERM", "operation not permitted", () => immutable),
        follow: () => {
          immutable = false;
        },
      };
    },
    message: notBackedUp(
      "EPERM: operation not permitted",
      isWindowsHost
        ? `Give "dist/bundle.js" to the account that runs this command with takeown (add /A in an elevated shell) and icacls /reset, ${moveThenRetry}`
        : `Give "dist/bundle.js" to the user and group that run this command with chown -h and clear any immutable flag, ${moveThenRetry}`,
    ),
  },
  "a file on another filesystem": {
    runs: true,
    cause: async (fixture) => ({
      links: refusedLink(fixture, "EXDEV", "cross-device link not permitted"),
      follow: moveAway(fixture),
    }),
    message: notBackedUp(
      "EXDEV: cross-device link not permitted",
      `Use a T3 home on the checkout's filesystem, or move "dist/bundle.js" outside the checkout if only it is on another one, ${thenRetryMoved}`,
    ),
  },
  "a file its own account cannot read": {
    runs: posix && !root,
    cause: async ({ bundle }) => {
      await NodeFSP.chmod(bundle, 0o000);
      return { follow: () => NodeFSP.chmod(bundle, 0o644) };
    },
    message: notBackedUp(
      "EACCES: permission denied",
      `Give the account that runs this command access to "dist/bundle.js" with chmod, or with chown if another account owns it, ${moveThenRetry}`,
    ),
  },
  "a folder its own account cannot read": {
    runs: posix && !root,
    cause: async ({ bundle }) => {
      const dist = NodePath.dirname(bundle);
      await NodeFSP.chmod(dist, 0o000);
      return { follow: () => NodeFSP.chmod(dist, 0o755) };
    },
    message: `${couldNotInspect}could not read directory "dist" (EACCES: permission denied). Give the account that runs this command access to "dist" with chmod, or with chown if another account owns it, or move it outside the checkout, ${retrySame}`,
    span: { operation: "inventory", check: "filesystem-error", path: '"dist"' },
  },
  "metadata that a copy would lose": {
    runs: posix,
    cause: async ({ bundle }) => {
      if (isDarwinHost) {
        await runFile("/usr/bin/xattr", ["-w", "com.example.copy", "secret-body", bundle]);
        return { follow: () => runFile("/usr/bin/xattr", ["-d", "com.example.copy", bundle]) };
      }
      await python("import os, sys; os.setxattr(sys.argv[1], 'user.copy', b'secret-body')", bundle);
      return {
        follow: () => python("import os, sys; os.removexattr(sys.argv[1], 'user.copy')", bundle),
      };
    },
    message: isDarwinHost
      ? notBackedUp(
          "extended attributes",
          `Clear the extended attributes on "dist/bundle.js", ${moveThenRetry}`,
        )
      : notBackedUp(
          "extended attributes or ACL",
          `Clear the access control list and extended attributes on "dist/bundle.js", ${moveThenRetry}`,
        ),
  },
  "a file flag that a copy would lose": {
    runs: posix,
    cause: async ({ bundle }) => {
      const flag = (linux: string, darwin: string) =>
        isDarwinHost
          ? runFile("/usr/bin/chflags", [darwin, bundle])
          : runFile("chattr", [linux, bundle]);
      await flag("+d", "nodump");
      return { follow: () => flag("-d", "dump") };
    },
    message: notBackedUp(
      "file flags",
      `Clear the file flags on "dist/bundle.js", ${moveThenRetry}`,
    ),
  },
  "permission bits that a copy cannot keep": {
    runs: posix,
    cause: async ({ bundle }) => {
      await NodeFSP.chmod(bundle, 0o2644);
      return { follow: () => NodeFSP.chmod(bundle, 0o644) };
    },
    message: notBackedUp(
      "setuid, setgid or sticky bit",
      `Clear the setuid, setgid and sticky bits on "dist/bundle.js", ${moveThenRetry}`,
    ),
  },
  "a file of another group": {
    runs: posix && new Set(process.getgroups?.()).size > 1,
    cause: async ({ bundle, root: folder }) => {
      const { uid, gid } = await NodeFSP.stat(folder);
      await NodeFSP.chown(bundle, uid, otherGroup(gid));
      return { follow: () => NodeFSP.chown(bundle, uid, gid) };
    },
    message: async ({ root: folder }) => {
      const { uid, gid } = await NodeFSP.stat(folder);
      return notBackedUp(
        "owned by another account or group",
        `Change the owner of "dist/bundle.js" to ${uid}:${gid} with chown -h, ${moveThenRetry}`,
      );
    },
  },
  "a T3 home whose group its account is not in": homeOfAnotherGroup(async () => undefined),
  "a T3 home whose group its account is not in, for a checkout of its second group":
    homeOfAnotherGroup(async (fixture) => {
      const { gid } = await NodeFSP.stat(fixture.root);
      await runFile("/usr/bin/chgrp", ["-R", String(otherGroup(gid)), fixture.root]);
    }),
  "a file whose group and backup group its account is not in": {
    // Neither group can be given to the other side, so only moving the file is enough.
    runs: isDarwinHost && !root && new Set(process.getgroups?.()).size > 1,
    cause: async (fixture) => {
      const { uid, gid } = await NodeFSP.stat(fixture.root);
      await NodeFSP.chown(fixture.bundle, uid, otherGroup(gid));
      vi.spyOn(process, "getgroups").mockReturnValue([]);
      return { follow: moveAway(fixture) };
    },
    message: notBackedUp(
      "owned by another account or group",
      `Move "dist/bundle.js" outside the checkout, ${thenRetryMoved}`,
    ),
  },
  // macOS stamps each new file. Giving every file a stamp of its own makes the inspector refuse
  // the copy here as it does there.
  "a copy that macOS stamps differently": {
    runs: isLinuxHost,
    cause: async (fixture) => {
      inspector.source = (source, { copyTo }) =>
        copyTo === undefined ? source : source.replaceAll('return b""', "return b'%d' % st.st_ino");
      return { follow: moveAway(fixture) };
    },
    message: notBackedUp(
      "provenance could not be copied",
      `Move "dist/bundle.js" outside the checkout, ${thenRetryMoved}`,
    ),
  },
  "a file still open for writing": {
    runs: isLinuxHost,
    cause: async ({ bundle }) => {
      const writer = await NodeFSP.open(bundle, "r+");
      return { follow: () => writer.close() };
    },
    message: notBackedUp(
      "open for writing in another program",
      `Stop writers modifying "dist/bundle.js", ${retrySame}`,
    ),
  },
  "a file too large for the time limit": {
    runs: posix,
    cause: async (fixture) => {
      inspector.failure = ({ copyTo }) => (copyTo === undefined ? undefined : killedInspector());
      return { follow: moveAway(fixture) };
    },
    message: notBackedUp(
      "timed out",
      `Check for a slow disk or mount, or move "dist/bundle.js" outside the checkout, ${thenRetryMoved}`,
    ),
  },
  "a disk that fills up during the copy": {
    runs: posix,
    cause: failedCopy("ENOSPC", "No space left on device"),
    message: notBackedUp(
      "saved copy: ENOSPC: No space left on device",
      `Free disk space on the volume that holds the T3 home, ${retrySame}`,
    ),
  },
  "a disk that fails during the copy": {
    runs: posix,
    cause: failedCopy("EIO", "Input/output error"),
    message: notBackedUp(
      "saved copy: EIO: Input/output error",
      `Check the volume that holds the T3 home, or move "dist/bundle.js" outside the checkout, ${thenRetryMoved}`,
    ),
  },
  "a disk too full for a backup folder": {
    runs: true,
    cause: refusedFolder(diskFull, isBackupFolder),
    message: `${couldNotInspect}could not create backup directory for "dist" (ENOSPC: no space left on device). Free disk space on the volume that holds the T3 home, ${retrySame}`,
    span: backupFolderSpan,
  },
  "a disk too full for the backup itself": {
    runs: true,
    cause: refusedFolder(diskFull, isBackup),
    message: `${couldNotInspect}backup directory could not be prepared (ENOSPC: no space left on device). Free disk space on the volume that holds the T3 home, ${retrySame}`,
    span: releaseHomeSpan,
  },
  "a quota reached by a backup folder": {
    runs: posix,
    cause: refusedFolder(quotaReached, isBackupFolder),
    message: `${couldNotInspect}could not create backup directory for "dist" (EDQUOT). Free disk space on the volume that holds the T3 home, ${retrySame}`,
    span: backupFolderSpan,
  },
  "a quota reached by the backup itself": {
    runs: posix,
    cause: refusedFolder(quotaReached, isBackup),
    message: `${couldNotInspect}backup directory could not be prepared (EDQUOT). Free disk space on the volume that holds the T3 home, ${retrySame}`,
    span: releaseHomeSpan,
  },
  "a quota reached by the folder for all backups": {
    runs: posix,
    cause: refusedFolder(quotaReached, isHome),
    message: `${couldNotInspect}backup directory could not be prepared (EDQUOT). Free disk space on the volume that holds the T3 home, ${retrySame}`,
    span: releaseHomeSpan,
  },
  "a T3 home that its account cannot write to": {
    runs: posix && !root,
    cause: async (fixture) => {
      await NodeFSP.mkdir(releaseHome(fixture), { recursive: true });
      await NodeFSP.chmod(releaseHome(fixture), 0o500);
      return { follow: () => NodeFSP.chmod(releaseHome(fixture), 0o700) };
    },
    message: `${couldNotInspect}backup directory could not be prepared (EACCES: permission denied). Ensure the T3 home release directory is accessible and retry release-worktree with --save-ignored.`,
    span: releaseHomeSpan,
  },
  "a missing inspector": {
    runs: posix,
    cause: async () => {
      inspector.installed = false;
      inspectorDoesNotStart("ENOENT");
      return { follow: inspectorWorks };
    },
    message: notBackedUp(
      "ENOENT: POSIX metadata inspector /usr/bin/python3 is unavailable",
      `Check that /usr/bin/python3 runs on this machine, ${retrySame}`,
    ),
  },
  "an inspector that its account may not run": {
    runs: posix,
    cause: async () => {
      inspectorDoesNotStart("EACCES");
      return { follow: inspectorWorks };
    },
    message: notBackedUp(
      "POSIX metadata inspector failed (EACCES)",
      `Check that /usr/bin/python3 runs on this machine, ${retrySame}`,
    ),
  },
  "an access control list that a copy takes from the T3 home": {
    runs: posix,
    cause: async (fixture) => {
      const state = NodePath.join(fixture.root, "state");
      await NodeFSP.mkdir(state);
      if (isDarwinHost) {
        await runFile("/bin/chmod", [
          "+a",
          "everyone allow read,file_inherit,directory_inherit",
          state,
        ]);
        return { follow: () => runFile("/bin/chmod", ["-N", releaseHome(fixture)]) };
      }
      await python(
        // The five entries of a default ACL that also lets one more user read.
        `import os, struct, sys
acl = struct.pack("<I", 2) + b"".join(struct.pack("<HHI", *entry) for entry in (
    (1, 7, 0xffffffff), (2, 4, 12345), (4, 5, 0xffffffff), (16, 5, 0xffffffff), (32, 5, 0xffffffff)))
os.setxattr(sys.argv[1], "system.posix_acl_default", acl)`,
        state,
      );
      return {
        follow: () =>
          python(
            "import os, sys\nfor name in os.listxattr(sys.argv[1]): os.removexattr(sys.argv[1], name)",
            releaseHome(fixture),
          ),
      };
    },
    // On macOS the saved folders take the list too, and they are checked before any file is copied.
    message: isDarwinHost
      ? `${couldNotInspect}directory ACL on saved backup of ".t3". Remove the inherited ACL with chmod -N on the T3 home release directory, ${retrySame}`
      : notBackedUp(
          "saved copy: extended attributes or ACL",
          `Clear the access control list and extended attributes on the T3 home release directory, ${retrySame}`,
        ),
    span: isDarwinHost
      ? { operation: "inventory", check: "directory-acl", path: '".t3"' }
      : savedFileSpan,
  },
  "a file changed after its copy": {
    runs: posix,
    cause: async (fixture) =>
      changedAfterCopy(fixture, () => NodeFSP.appendFile(fixture.bundle, " and more")),
    message: notVerified(
      "Independent backup identity changed",
      `Stop writers modifying "dist/bundle.js", ${retrySame}`,
    ),
    span: verifiedCopySpan,
    retained: "Independent backup identity changed",
  },
  "a file opened for writing after its copy": {
    runs: isLinuxHost,
    cause: async (fixture) => {
      let writer: NodeFSP.FileHandle | undefined;
      return changedAfterCopy(
        fixture,
        async () => {
          writer ??= await NodeFSP.open(fixture.bundle, "r+");
        },
        () => writer?.close(),
      );
    },
    message: notVerified(
      "open for writing in another program",
      `Stop writers modifying "dist/bundle.js", ${retrySame}`,
    ),
    span: verifiedCopySpan,
    retained: "open for writing in another program",
  },
  "a Windows file with a second data stream": {
    runs: posix,
    cause: async (fixture) =>
      changedAfterCopy(
        fixture,
        () => {
          windows.refusal = new WindowsWorktreeInspectionError("private-stream", {
            entryPath: "dist/bundle.js",
          });
        },
        () => {
          windows.refusal = undefined;
        },
      ),
    message: notVerified(
      "private-stream at dist/bundle.js",
      `Clear the alternate data streams on "dist/bundle.js", or move it outside the checkout, ${retrySame}`,
    ),
    span: verifiedCopySpan,
    retained: "private-stream at dist/bundle.js",
  },
};

for (const [name, refusal] of Object.entries(savedFileRefusals)) {
  it.live.skipIf(!refusal.runs)(`${name} is released once the remedy is followed`, () =>
    Effect.gen(function* () {
      const fixture = yield* ignoredBundle;
      const {
        follow,
        links = copiedBundle(fixture),
        files = fixture.fs,
      } = yield* Effect.promise(() => refusal.cause(fixture));
      const { message } = refusal;
      const refused = yield* refusedRelease(fixture, links).pipe(
        Effect.provideService(FileSystem.FileSystem, files),
      );
      expect(refused).toEqual({
        tag: "WorktreeBackupError",
        message:
          typeof message === "function" ? yield* Effect.promise(() => message(fixture)) : message,
        span: refusal.span ?? savedFileSpan,
        retained:
          refusal.retained === undefined
            ? []
            : [expect.stringContaining(`"reason":"${refusal.retained}"`)],
      });

      yield* Effect.promise(async () => follow());

      // The same system answers again, so only the remedy can have cleared the cause.
      yield* queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
        Effect.provideService(BackupLinks, links),
        Effect.provideService(FileSystem.FileSystem, files),
      );
      expect((yield* readQueuedRequest(fixture.checkout)).worktreePath).toBe(fixture.checkout);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
  );
}

interface RefusedTwins {
  /** Creates two entries that are both refused. */
  readonly create: (
    fixture: BundleFixture,
    twins: readonly [string, string],
  ) => Promise<typeof BackupLinks.Service>;
  /** The late twin holds this call until the early one has been listed. */
  readonly holds: { readonly call: "mkdir" | "lstat"; readonly onSavedCopy: boolean };
  /** The last call on a twin before it is listed. */
  readonly lists: { readonly call: "readdir" | "lstat"; readonly onSavedCopy: boolean };
  readonly check: string;
}
const inspection = { call: "lstat", onSavedCopy: false } as const;
const systemRefusal = (code: string) => Object.assign(new Error(code), { code });
/** The system answers with `code` when a file other than the setup output is linked. */
const linksRefused = (fixture: BundleFixture, code: string): typeof BackupLinks.Service => ({
  limit: async () => 10n,
  link: async (source, target) => {
    if (source !== fixture.bundle && String(source).startsWith(NodePath.dirname(fixture.bundle)))
      throw systemRefusal(code);
    return NodeFSP.link(source, target);
  },
});
const refusedTwins: Record<string, RefusedTwins> = {
  folders: {
    create: async (fixture, twins) => {
      for (const folder of twins) {
        await NodeFSP.mkdir(folder);
        if (isDarwinHost)
          await runFile("/usr/bin/xattr", ["-w", "com.example.folder", "private data", folder]);
        else
          await python(
            "import os, sys; os.setxattr(sys.argv[1], 'user.folder', b'private data')",
            folder,
          );
      }
      return copiedBundle(fixture);
    },
    holds: { call: "mkdir", onSavedCopy: true },
    lists: { call: "readdir", onSavedCopy: false },
    check: "directory-extended-attribute",
  },
  files: {
    create: async (fixture, twins) => {
      for (const file of twins) await NodeFSP.writeFile(file, "output");
      return linksRefused(fixture, "EPERM");
    },
    holds: inspection,
    lists: inspection,
    check: "file-backup",
  },
  "names of one file": {
    create: async (fixture, [name, alias]) => {
      await NodeFSP.writeFile(name, "output");
      await NodeFSP.link(name, alias);
      return linksRefused(fixture, "EPERM");
    },
    holds: inspection,
    lists: inspection,
    check: "file-backup",
  },
  symlinks: {
    create: async (fixture, twins) => {
      for (const link of twins) await NodeFSP.symlink("bundle.js", link);
      return {
        ...copiedBundle(fixture),
        lstat: (async (target, options) => {
          if (twins.includes(String(target))) throw systemRefusal("EIO");
          return NodeFSP.lstat(target, options as never);
        }) as typeof NodeFSP.lstat,
      };
    },
    holds: inspection,
    lists: inspection,
    check: "filesystem-error",
  },
  "copied files": {
    create: async (fixture, twins) => {
      for (const file of twins) await NodeFSP.writeFile(file, "output");
      const { links } = changedAfterCopy(fixture, async () => {
        for (const file of twins) await NodeFSP.appendFile(file, " and more");
      });
      return { ...links, link: linksRefused(fixture, "EMLINK").link };
    },
    holds: { call: "lstat", onSavedCopy: true },
    lists: { call: "lstat", onSavedCopy: true },
    check: "independent-copy",
  },
};

for (const [kind, { create, holds, lists, check }] of Object.entries(refusedTwins)) {
  it.live.skipIf(isWindowsHost)(
    `names the same one of two refused ${kind} whichever of them is listed last`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* ignoredBundle;
        const names = ["one", "two"] as const;
        const inCheckout = (name: string) => NodePath.join(fixture.checkout, "dist", name);
        const links = yield* Effect.promise(() =>
          create(fixture, [inCheckout(names[0]), inCheckout(names[1])]),
        );
        const isTwin = (path: string, name: string, onSavedCopy: boolean) =>
          onSavedCopy
            ? path.startsWith(releaseHome(fixture)) && path.endsWith(NodePath.join("dist", name))
            : path === inCheckout(name);
        const refusals = [];
        for (const [early, late] of [names, [names[1], names[0]]] as const) {
          const { promise: listed, resolve } = Promise.withResolvers<void>();
          disk.turn = (call, path) =>
            call === holds.call && isTwin(path, late, holds.onSavedCopy) ? listed : undefined;
          disk.read = (call, path) => {
            if (call === lists.call && isTwin(path, early, lists.onSavedCopy)) resolve();
          };
          const { message, span, retained } = yield* refusedRelease(fixture, links);
          refusals.push({
            message,
            span,
            retained: retained.map((entry) => /"entry":"[^,]*"/.exec(entry)?.[0]),
          });
        }
        // The entry itself, so a refusal of anything else in the checkout cannot pass for it.
        expect(refusals[0]?.span).toMatchObject({ check, path: '"dist/one"' });
        expect(refusals[1]).toEqual(refusals[0]);
      }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
  );
}

it.live("names the earliest refused file even if a later one is refused first", () =>
  Effect.gen(function* () {
    const fixture = yield* ignoredBundle;
    const dist = NodePath.dirname(fixture.bundle);
    for (let part = 0; part < 20; part++)
      yield* fixture.fs.writeFileString(NodePath.join(dist, `part-${part}.js`), "output");
    const [first, second] = (yield* Effect.promise(() => NodeFSP.readdir(dist))).map((name) =>
      NodePath.join(dist, name),
    );
    const { promise: laterRefused, resolve } = Promise.withResolvers<void>();
    let linked = 0;
    const { span } = yield* refusedRelease(fixture, {
      limit: async () => 10n,
      link: async (source, target) => {
        // 16 files are saved at a time. Only the worker of the first one goes on to a 17th.
        if (++linked === 17) {
          resolve();
          throw systemRefusal("EPERM");
        }
        if (source !== first) await laterRefused;
        if (source === second) throw systemRefusal("EPERM");
        return NodeFSP.link(source, target);
      },
    });
    expect(span).toEqual({
      ...savedFileSpan,
      path: `"dist/${NodePath.basename(second!)}"`,
    });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("names the first of two unreadable saved caches even if the second fails sooner", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const saved = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-cache-order-" }),
    );
    const roots = ["node_modules/.cache", "node_modules/.vite"] as const;
    for (const cache of roots)
      yield* fs.makeDirectory(NodePath.join(saved, cache), { recursive: true });
    const { promise: secondFailed, resolve } = Promise.withResolvers<void>();
    const failure = yield* Effect.promise(() =>
      savedCacheDigest(saved, roots, new AbortController().signal, (async (file) => {
        if (file === NodePath.join(saved, roots[1])) resolve();
        else await secondFailed;
        throw systemRefusal("EIO");
      }) as typeof NodeFSP.lstat).then(
        () => null,
        (error: unknown) => error,
      ),
    );
    expect(failure).toMatchObject({ relativePath: roots[0] });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("an unreadable hard-link limit names the probe instead of blaming a file", () =>
  Effect.gen(function* () {
    const fixture = yield* ignoredBundle;
    const refused = yield* refusedRelease(fixture, {
      limit: async () => {
        throw Object.assign(new Error("spawn /usr/bin/getconf ENOENT"), { code: "ENOENT" });
      },
      link: NodeFSP.link,
    });
    expect(refused).toEqual({
      tag: "WorktreeBackupError",
      message: `${couldNotSave}the checkout's hard-link limit could not be read (ENOENT). Check that getconf LINK_MAX answers in the checkout, then retry release-worktree with --save-ignored.`,
      span: { operation: "capture", check: "hard-link-limit", path: undefined },
      retained: [],
    });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("a file replaced while it is saved names itself in the refusal and the kept backup", () =>
  Effect.gen(function* () {
    const fixture = yield* ignoredBundle;
    const { path, root, bundle } = fixture;
    const refused = yield* refusedRelease(fixture, {
      limit: async () => 10n,
      link: async (source, target) => {
        await NodeFSP.link(source, target);
        if (source !== bundle) return;
        const replacement = path.join(root, "replacement.js");
        await NodeFSP.writeFile(replacement, "newer output");
        await NodeFSP.rename(replacement, bundle);
      },
    });
    expect(refused).toMatchObject({
      tag: "WorktreeBackupError",
      message: notBackedUp(
        "Ignored file has no matching retained link",
        `Stop writers modifying "dist/bundle.js", ${retrySame}`,
      ),
      span: savedFileSpan,
    });
    // The replaced file's old contents live only in the backup, so its log says which file kept it.
    expect(refused.retained).toHaveLength(1);
    expect(refused.retained[0]).toContain(JSON.stringify(JSON.stringify("dist/bundle.js")));
    expect(refused.retained[0]).toContain("Ignored file has no matching retained link");
    expect(refused.retained[0]).not.toContain(root);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "a hold says which files a timed-out backup check had reached and what to look at",
  () =>
    Effect.gen(function* () {
      const fixture = yield* ignoredBundle;
      yield* queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
        Effect.provideService(BackupLinks, copiedBundle(fixture)),
      );
      const request = yield* readQueuedRequest(fixture.checkout);
      inspector.failure = ({ files }) => (files ? killedInspector() : undefined);
      expect(yield* releaseHold(request, fixture.project)).toBe(
        "comparing ignored files with their preserved copy timed out (Independent backup no longer matches the original files: independent copy of ignored files could not be verified (timed out). Check for a slow disk or mount, or move large files outside the checkout, then retry release-worktree with --save-ignored.)",
      );
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "a hold says that the setup output check timed out when its metadata inspection did",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      yield* queueRelease(fixture, "finished", { saveIgnored: false });
      const request = yield* readQueuedRequest(fixture.checkout);
      inspector.failure = killedInspector;
      expect(yield* releaseHold(request, fixture.project)).toBe(
        "verifying standard setup output timed out",
      );
      inspector.failure = () => undefined;
      expect(yield* releaseHold(request, fixture.project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it("parseDarwinDirectoryListing blames metadata on the saved folder on the T3 home, not on the checkout", () => {
  const clean = "drwxr-xr-x  2 501 20 - 64 Dec 20 12:00 /wt/dist";
  const refusal = (...saved: string[]) => {
    try {
      parseDarwinDirectoryListing([clean, ...saved].join("\n"), ["dist"]);
    } catch (error) {
      const { check, detail, remedy } = error as { check: string; detail: string; remedy: string };
      return { check, detail, remedy };
    }
    return expect.unreachable("expected a refusal about the saved folder");
  };
  const home = "on the T3 home release directory, then retry release-worktree with --save-ignored.";
  expect(refusal("drwxr-xr-x  2 501 20 hidden 64 Dec 20 12:00 /saved/dist")).toEqual({
    check: "directory-flags",
    detail: 'directory flags (hidden) on saved backup of "dist"',
    remedy: `Clear BSD flags with chflags ${home}`,
  });
  expect(
    refusal(
      "drwxr-xr-x+ 2 501 20 - 64 Dec 20 12:00 /saved/dist",
      " 0: group:everyone inherited allow readattr",
    ),
  ).toEqual({
    check: "directory-acl",
    detail: 'directory ACL on saved backup of "dist"',
    remedy: `Remove the inherited ACL with chmod -N ${home}`,
  });
  expect(
    refusal("drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/dist", "\tcom.example.inherited\t 10"),
  ).toEqual({
    check: "directory-extended-attribute",
    detail: 'extra extended attribute com.example.inherited on saved backup of "dist"',
    remedy: `Strip the listed extended attribute with xattr -d ${home}`,
  });
});

it("parseDarwinDirectoryListing reports extra extended attributes, flags, ACLs, and provenance mismatches by path", () => {
  const clean = [
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /wt/dist",
    "\tcom.apple.provenance\t11",
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/dist",
    "\tcom.apple.provenance\t11",
  ].join("\n");
  expect(parseDarwinDirectoryListing(clean, ["dist"])).toEqual(["./dist"]);

  const cargoTarget = [
    "drwxr-xr-x@ 5 501 20 - 160 Dec 20 12:00 /wt/native/resource-monitor/target",
    "\tcom.apple.fileprovider.ignore#P\t  1",
    "\tcom.apple.metadata:com_apple_backup_excludeItem\t 61",
    "\tcom.apple.provenance\t 11",
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/native/resource-monitor/target",
    "\tcom.apple.provenance\t 11",
  ].join("\n");
  expect(() =>
    parseDarwinDirectoryListing(cargoTarget, ["native/resource-monitor/target"]),
  ).toThrow(
    /extra extended attributes com\.apple\.fileprovider\.ignore#P, com\.apple\.metadata:com_apple_backup_excludeItem on "native\/resource-monitor\/target"/,
  );

  const provenanceFirstExtra = [
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /wt/dist/a",
    "\tcom.apple.provenance\t 11",
    "\tcom.apple.metadata:com_apple_backup_excludeItem\t 61",
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/dist/a",
    "\tcom.apple.provenance\t 11",
  ].join("\n");
  expect(() => parseDarwinDirectoryListing(provenanceFirstExtra, ["dist/a"])).toThrow(
    /extra extended attribute com\.apple\.metadata:com_apple_backup_excludeItem on "dist\/a"/,
  );

  const aclWithProvenance = [
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /wt/dist/acl-dir",
    "\tcom.apple.provenance\t11",
    " 0: group:everyone allow readattr",
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/dist/acl-dir",
    "\tcom.apple.provenance\t11",
  ].join("\n");
  expect(() => parseDarwinDirectoryListing(aclWithProvenance, ["dist/acl-dir"])).toThrow(
    /directory ACL on "dist\/acl-dir"/,
  );

  const bsdFlags = [
    "drwxr-xr-x  2 501 20 hidden 64 Dec 20 12:00 /wt/dist/hidden-dir",
    "drwxr-xr-x  2 501 20 - 64 Dec 20 12:00 /saved/dist/hidden-dir",
  ].join("\n");
  expect(() => parseDarwinDirectoryListing(bsdFlags, ["dist/hidden-dir"])).toThrow(
    /directory flags \(hidden\) on "dist\/hidden-dir"/,
  );

  const provenanceSizeDiff = [
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /wt/dist/prov-dir",
    "\tcom.apple.provenance\t11",
    "drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/dist/prov-dir",
    "\tcom.apple.provenance\t12",
  ].join("\n");
  expect(() => parseDarwinDirectoryListing(provenanceSizeDiff, ["dist/prov-dir"])).toThrow(
    /saved directory provenance size differs at "dist\/prov-dir"/,
  );
});

it("parseLinuxPaxDirectoryArchive names the offending path and metadata kind without attribute values", () => {
  const dirHeader = () => {
    const block = Buffer.alloc(512);
    block[156] = 53;
    return block;
  };
  const paxBlock = (records: readonly string[]) => {
    const payload = Buffer.concat(
      records.map((entry) => {
        const body = `${entry}\n`;
        let len = Buffer.byteLength(body) + 2;
        while (Buffer.byteLength(`${len} ${body}`) !== len) {
          len = Buffer.byteLength(`${len} ${body}`);
        }
        return Buffer.from(`${len} ${body}`, "utf8");
      }),
    );
    const header = Buffer.alloc(512);
    header[156] = 120;
    header.write(payload.length.toString(8).padStart(11, "0"), 124, "ascii");
    const padded = Buffer.alloc(Math.ceil(payload.length / 512) * 512);
    payload.copy(padded);
    return Buffer.concat([header, padded]);
  };
  const eof = Buffer.alloc(1024);

  const clean = Buffer.concat([dirHeader(), dirHeader(), eof]);
  expect(() => parseLinuxPaxDirectoryArchive(clean, ["dist/a", "dist/b"])).not.toThrow();

  const xattrTar = Buffer.concat([
    dirHeader(),
    paxBlock(["SCHILY.xattr.user.custom_tag=secret-value-never-printed"]),
    dirHeader(),
    eof,
  ]);
  expect(() => parseLinuxPaxDirectoryArchive(xattrTar, ["dist/ok", "dist/tagged"])).toThrow(
    /extra extended attribute user\.custom_tag on "dist\/tagged"/,
  );
  try {
    parseLinuxPaxDirectoryArchive(xattrTar, ["dist/ok", "dist/tagged"]);
  } catch (error) {
    expect(String(error)).not.toContain("secret-value-never-printed");
  }

  const aclTar = Buffer.concat([paxBlock(["SCHILY.acl.access=user::rwx"]), dirHeader(), eof]);
  expect(() => parseLinuxPaxDirectoryArchive(aclTar, ["dist/acl"])).toThrow(
    /POSIX ACL on "dist\/acl"/,
  );

  const selinuxTar = Buffer.concat([
    paxBlock(["RHT.security.selinux=unconfined_u:object_r:user_home_t:s0"]),
    dirHeader(),
    eof,
  ]);
  expect(() => parseLinuxPaxDirectoryArchive(selinuxTar, ["dist/selinux"])).toThrow(
    /SELinux label on "dist\/selinux"/,
  );
});

it("formatDarwinSymlinkLinkFailure pinpoints the failing symlink and strips checkout and backup paths", () => {
  const cwd = "/Users/dev/.t3/worktrees/app/wt-1";
  const saved = "/Users/dev/.t3/userdata/worktree-releases/saved-abc";
  const parent = `${saved}/node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework`;
  const sourceA = `${cwd}/node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework/Resources`;
  const sourceB = `${cwd}/node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework/Squirrel`;
  const issue = formatDarwinSymlinkLinkFailure({
    cwd,
    saved,
    parent,
    sources: [sourceA, sourceB],
    error: Object.assign(new Error("Command failed: /bin/ln -P"), {
      stderr: `ln: ${parent}/Squirrel: Operation not permitted\n`,
    }),
  });
  expect(issue.check).toBe("symlink-hard-link");
  expect(issue.relativePath).toBe(
    "node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework/Squirrel",
  );
  expect(issue.detail).toBe(
    'could not hard-link symlink at "node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework/Squirrel" (Operation not permitted)',
  );
  expect(issue.detail).not.toContain(cwd);
  expect(issue.detail).not.toContain(saved);
  expect(issue.remedy).toContain("--no-save-ignored");

  const fallbackIssue = formatDarwinSymlinkLinkFailure({
    cwd,
    saved,
    parent,
    sources: [sourceA, sourceB],
    missingTargets: [sourceB],
    error: Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }),
  });
  expect(fallbackIssue.relativePath).toBe(
    "node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework/Squirrel",
  );
  expect(fallbackIssue.detail).toContain("EPERM: operation not permitted");

  const bareExitIssue = formatDarwinSymlinkLinkFailure({
    cwd,
    saved,
    parent,
    sources: [sourceB],
    error: Object.assign(new Error(`Command failed: /bin/ln -P ${sourceB} ${parent}`), {
      code: 1,
      cmd: `/bin/ln -P ${sourceB} ${parent}`,
      stderr: "",
    }),
  });
  expect(bareExitIssue.detail).toBe(
    'could not hard-link symlink at "node_modules/electron/dist/Electron.app/Contents/Frameworks/Squirrel.framework/Squirrel" (exited with code 1)',
  );
  expect(bareExitIssue.detail).not.toContain("/bin/ln");
  expect(bareExitIssue.detail).not.toContain(cwd);
  expect(bareExitIssue.detail).not.toContain(saved);

  const backslashSource = `${cwd}/dist/a\\b`;
  const backslashIssue = formatDarwinSymlinkLinkFailure({
    cwd,
    saved,
    parent: `${saved}/dist`,
    sources: [backslashSource],
    error: Object.assign(new Error("Command failed"), {
      stderr: `ln: ${saved}/dist/a\\b: Operation not permitted\n`,
    }),
    allowOrdinaryRetry: false,
  });
  expect(backslashIssue.relativePath).toBe("dist/a\\b");
  expect(backslashIssue.detail).toBe(
    'could not hard-link symlink at "dist/a\\\\b" (Operation not permitted)',
  );
  expect(backslashIssue.detail).not.toContain("dist/a/b");
  expect(backslashIssue.remedy).not.toContain("--no-save-ignored");
});

it.each([
  {
    reason: "No space left on device",
    remedy: `Free disk space on the volume that holds the T3 home, ${retrySame}`,
  },
  {
    reason: "Disc quota exceeded",
    detail: "Disk quota exceeded",
    remedy: `Free disk space on the volume that holds the T3 home, ${retrySame}`,
  },
  {
    reason: "Cross-device link",
    remedy: `Use a T3 home on the checkout's filesystem, or move "dist/link" outside the checkout if only it is on another one, ${thenRetryMoved}`,
  },
  {
    reason: "No such file or directory",
    remedy: `Stop writers modifying "dist/link", ${retrySame}`,
  },
  {
    reason: "A reason nobody listed",
    detail: "exited with code 1",
    remedy: `Move "dist/link" outside the checkout, ${thenRetryMoved}`,
  },
])("a symlink that macOS does not link ($reason) asks for the fitting step", (row) => {
  const issue = formatDarwinSymlinkLinkFailure({
    cwd: "/checkout",
    saved: "/home/saved-1",
    parent: "/home/saved-1/dist",
    sources: ["/checkout/dist/link"],
    error: Object.assign(new Error("Command failed: /bin/ln"), {
      code: 1,
      stderr: `ln: /home/saved-1/dist/link: ${row.reason}\n`,
    }),
  });
  expect(issue.detail).toBe(
    `could not hard-link symlink at "dist/link" (${row.detail ?? row.reason})`,
  );
  expect(issue.remedy).toBe(row.remedy);
});

it("formatDirectoryMetadataProbeFailure maps locale-escaped GNU tar paths without leaking checkout roots", () => {
  const cwd = "/home/example/Проект";
  const saved = "/home/example/.t3/userdata/worktree-releases/saved-1";
  const source = `${cwd}/dist`;
  const target = `${saved}/dist`;
  const rawStderr =
    "/bin/tar: ./home/example/\\320\\237\\321\\200\\320\\276\\320\\265\\320\\272\\321\\202/dist: Cannot stat: No such file or directory";
  const issue = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [
      { source: `${cwd}/other`, target: `${saved}/other` },
      { source, target },
    ],
    relativePaths: ["other", "dist"],
    cause: Object.assign(new Error(`Command failed: /bin/tar -C / .${source}`), {
      code: 2,
      cmd: `/bin/tar -C / .${source}`,
      stderr: rawStderr,
    }),
  });
  expect(issue.relativePath).toBe("dist");
  expect(issue.detail).toBe(
    'directory metadata inspection for "dist" failed (No such file or directory)',
  );
  expect(issue.detail).not.toContain("/home/example");
  expect(issue.detail).not.toContain("\\320");
  expect(issue.detail).not.toContain("/bin/tar");
  expect(issue.cause).toBeDefined();

  // Control characters, prefix siblings, and filenames containing POSIX error phrases must not misattribute.
  const tabIssue = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [
      { source: "/wt/dist", target: "/saved/dist" },
      { source: "/wt/dist\tb", target: "/saved/dist\tb" },
    ],
    relativePaths: ["dist", "dist\tb"],
    cause: Object.assign(new Error("Command failed: /bin/tar"), {
      code: 2,
      stderr: "/bin/tar: ./wt/dist\\tb: Cannot stat: No such file or directory",
    }),
  });
  expect(tabIssue.relativePath).toBe("dist\tb");
  expect(tabIssue.detail).toBe(
    'directory metadata inspection for "dist\\tb" failed (No such file or directory)',
  );
  expect(tabIssue.remedy).not.toContain('"dist"');

  const errorNamedIssue = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [{ source: "/wt/permission denied", target: "/saved/permission denied" }],
    relativePaths: ["permission denied"],
    cause: Object.assign(new Error("Command failed: /bin/tar"), {
      code: 2,
      stderr: "/bin/tar: ./wt/permission denied: Cannot stat: No such file or directory",
    }),
  });
  expect(errorNamedIssue.relativePath).toBe("permission denied");
  expect(errorNamedIssue.detail).toBe(
    'directory metadata inspection for "permission denied" failed (No such file or directory)',
  );

  const darwinNamedIssue = formatDarwinSymlinkLinkFailure({
    cwd: "/wt",
    saved: "/saved",
    parent: "/saved",
    sources: ["/wt/permission denied"],
    error: Object.assign(new Error("Command failed"), {
      stderr: "ln: /saved/permission denied: Operation not permitted\n",
    }),
  });
  expect(darwinNamedIssue.relativePath).toBe("permission denied");
  expect(darwinNamedIssue.detail).toBe(
    'could not hard-link symlink at "permission denied" (Operation not permitted)',
  );

  // Diagnostic-shaped siblings and escaped-vs-literal sibling pairs must never misattribute.
  const cannotStatSibling = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [
      { source: "/wt/dist", target: "/saved/dist" },
      { source: "/wt/dist: Cannot stat", target: "/saved/dist: Cannot stat" },
    ],
    relativePaths: ["dist", "dist: Cannot stat"],
    cause: Object.assign(new Error("Command failed: /bin/tar"), {
      code: 2,
      stderr: "/bin/tar: ./wt/dist: Cannot stat: No such file or directory",
    }),
  });
  expect(cannotStatSibling.relativePath).toBe("dist");
  expect(cannotStatSibling.detail).toBe(
    'directory metadata inspection for "dist" failed (No such file or directory)',
  );
  expect(cannotStatSibling.remedy).not.toContain("Cannot stat");

  const literalColonSibling = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [
      { source: "/wt/dist", target: "/saved/dist" },
      { source: "/wt/dist: Permission denied", target: "/saved/dist: Permission denied" },
    ],
    relativePaths: ["dist", "dist: Permission denied"],
    cause: Object.assign(new Error("Command failed: /bin/tar"), {
      code: 2,
      stderr: "/bin/tar: ./wt/dist\\: Permission denied: Cannot stat: No such file or directory",
    }),
  });
  expect(literalColonSibling.relativePath).toBe("dist: Permission denied");
  expect(literalColonSibling.detail).toBe(
    'directory metadata inspection for "dist: Permission denied" failed (No such file or directory)',
  );

  const tabVsLiteralBackslash = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [
      { source: "/wt/dist\tb", target: "/saved/dist\tb" },
      { source: "/wt/dist\\tb", target: "/saved/dist\\tb" },
    ],
    relativePaths: ["dist\tb", "dist\\tb"],
    cause: Object.assign(new Error("Command failed: /bin/tar"), {
      code: 2,
      stderr: "/bin/tar: ./wt/dist\\tb: Cannot stat: No such file or directory",
    }),
  });
  expect(tabVsLiteralBackslash.relativePath).toBe("dist\tb");
  expect(tabVsLiteralBackslash.detail).toBe(
    'directory metadata inspection for "dist\\tb" failed (No such file or directory)',
  );

  const literalBackslashVsTab = formatDirectoryMetadataProbeFailure({
    probe: "directory metadata inspection",
    pairs: [
      { source: "/wt/dist\tb", target: "/saved/dist\tb" },
      { source: "/wt/dist\\tb", target: "/saved/dist\\tb" },
    ],
    relativePaths: ["dist\tb", "dist\\tb"],
    cause: Object.assign(new Error("Command failed: /bin/tar"), {
      code: 2,
      stderr: "/bin/tar: ./wt/dist\\\\tb: Cannot stat: No such file or directory",
    }),
  });
  expect(literalBackslashVsTab.relativePath).toBe("dist\\tb");
  expect(literalBackslashVsTab.detail).toBe(
    'directory metadata inspection for "dist\\\\tb" failed (No such file or directory)',
  );

  const darwinDiagnosticSibling = formatDarwinSymlinkLinkFailure({
    cwd: "/wt",
    saved: "/saved",
    parent: "/saved",
    sources: ["/wt/app", "/wt/app: Operation not permitted"],
    missingTargets: ["/wt/app"],
    error: Object.assign(new Error("Command failed"), {
      stderr: "ln: /saved/app: Operation not permitted\n",
    }),
  });
  expect(darwinDiagnosticSibling.relativePath).toBe("app");
  expect(darwinDiagnosticSibling.detail).toBe(
    'could not hard-link symlink at "app" (Operation not permitted)',
  );
  expect(darwinDiagnosticSibling.remedy).not.toContain("app: Operation not permitted");

  // Even without missingTargets, an unquoted trailing sibling name must not consume the diagnostic suffix.
  const darwinDiagnosticSiblingNoMissing = formatDarwinSymlinkLinkFailure({
    cwd: "/wt",
    saved: "/saved",
    parent: "/saved",
    sources: ["/wt/app", "/wt/app: Operation not permitted"],
    error: Object.assign(new Error("Command failed"), {
      stderr: "ln: /saved/app: Operation not permitted\n",
    }),
  });
  expect(darwinDiagnosticSiblingNoMissing.relativePath).toBe("app");
  expect(darwinDiagnosticSiblingNoMissing.detail).toBe(
    'could not hard-link symlink at "app" (Operation not permitted)',
  );

  // Ambiguous provenance read with multiple recognized matches stays unattributed rather than blaming a sibling.
  const ambiguousProvenance = formatDirectoryMetadataProbeFailure({
    probe: "directory provenance read",
    pairs: [
      { source: "/wt/dist", target: "/saved/dist" },
      { source: "/wt/dist: No such xattr", target: "/saved/dist: No such xattr" },
    ],
    relativePaths: ["dist", "dist: No such xattr"],
    rawStderr: "xattr: ./dist: No such xattr: Permission denied",
  });
  expect(ambiguousProvenance.relativePath).toBeUndefined();
  expect(ambiguousProvenance.detail).toBe("directory provenance read failed (Permission denied)");
  expect(ambiguousProvenance.remedy).not.toContain('"dist');

  // Diagnostic-shaped siblings with unrecognized terminal errnos must resolve path boundaries without reason-biased misattribution.
  const lsUnrecognized = formatDirectoryMetadataProbeFailure({
    probe: "directory listing",
    pairs: [
      { source: "/wt/app", target: "/saved/app" },
      { source: "/wt/app: Permission denied", target: "/saved/app: Permission denied" },
    ],
    relativePaths: ["app", "app: Permission denied"],
    cause: Object.assign(new Error("Command failed: /bin/ls"), {
      code: 1,
      cmd: "/bin/ls -ldfnObe@ /wt/app",
      stderr: "ls: /wt/app: Permission denied: Operation timed out\n",
    }),
  });
  expect(lsUnrecognized.relativePath).toBe("app: Permission denied");
  expect(lsUnrecognized.detail).toBe(
    'directory listing for "app: Permission denied" failed (exited with code 1)',
  );
  expect(lsUnrecognized.remedy).not.toContain('"app"');

  for (const missingTargets of [["/wt/app", "/wt/app: Permission denied"], undefined] as const) {
    const lnUnrecognized = formatDarwinSymlinkLinkFailure({
      cwd: "/wt",
      saved: "/saved",
      parent: "/saved",
      sources: ["/wt/app", "/wt/app: Permission denied"],
      ...(missingTargets === undefined ? {} : { missingTargets }),
      error: Object.assign(new Error("Command failed: /bin/ln"), {
        code: 1,
        cmd: "/bin/ln -P /wt/app /saved",
        stderr: "ln: /saved/app: Permission denied: Operation timed out\n",
      }),
    });
    expect(lnUnrecognized.relativePath).toBe("app: Permission denied");
    expect(lnUnrecognized.detail).toBe(
      'could not hard-link symlink at "app: Permission denied" (exited with code 1)',
    );
    expect(lnUnrecognized.remedy).not.toContain('"app"');
  }

  const xattrUnrecognized = formatDirectoryMetadataProbeFailure({
    probe: "directory provenance read",
    pairs: [
      { source: "/wt/app", target: "/saved/app" },
      { source: "/wt/app: Permission denied", target: "/saved/app: Permission denied" },
    ],
    relativePaths: ["app", "app: Permission denied"],
    cause: Object.assign(new Error("Command failed: /usr/bin/xattr"), {
      code: 1,
      cmd: "/usr/bin/xattr -px com.apple.provenance ./app",
      stderr: "xattr: ./app: Permission denied: Operation timed out\n",
    }),
  });
  expect(xattrUnrecognized.relativePath).toBeUndefined();
  expect(xattrUnrecognized.detail).toBe("directory provenance read failed (exited with code 1)");
  expect(xattrUnrecognized.remedy).not.toContain('"app');

  // Reverse check: when `app` itself fails with `Permission denied`, the sibling `app: Permission denied` must not steal attribution.
  const lsActualApp = formatDirectoryMetadataProbeFailure({
    probe: "directory listing",
    pairs: [
      { source: "/wt/app", target: "/saved/app" },
      { source: "/wt/app: Permission denied", target: "/saved/app: Permission denied" },
    ],
    relativePaths: ["app", "app: Permission denied"],
    rawStderr: "ls: /wt/app: Permission denied",
  });
  expect(lsActualApp.relativePath).toBe("app");
  expect(lsActualApp.detail).toBe('directory listing for "app" failed (Permission denied)');
});

it.live.runIf(isLinuxHost)(
  "formatDirectoryMetadataProbeFailure redacts real LC_ALL=C GNU tar errors for non-ASCII roots, control chars, and error-phrase names",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-tar-locale-" }),
      );
      const cwd = path.join(root, "Проект");
      yield* fs.makeDirectory(cwd);
      const runTarProbe = (targetPath: string) =>
        Effect.promise(async () => {
          try {
            await runFile(
              "/bin/tar",
              [
                "--create",
                "--file=-",
                "--format=pax",
                "--no-recursion",
                "--no-unquote",
                "-C",
                "/",
                "." + targetPath,
              ],
              { encoding: "buffer", env: { ...process.env, LC_ALL: "C", TAR_OPTIONS: "" } },
            );
            return null;
          } catch (error) {
            return error;
          }
        });

      const missingDir = path.join(cwd, "dist");
      const tarError = yield* runTarProbe(missingDir);
      expect(tarError).not.toBeNull();
      const issue = formatDirectoryMetadataProbeFailure({
        probe: "directory metadata inspection",
        pairs: [{ source: missingDir, target: path.join(root, "saved", "dist") }],
        relativePaths: ["dist"],
        cause: tarError,
      });
      expect(issue.relativePath).toBe("dist");
      expect(issue.detail).toBe(
        'directory metadata inspection for "dist" failed (No such file or directory)',
      );
      expect(issue.detail).not.toContain(root);
      expect(issue.detail).not.toContain("\\320");
      expect(issue.detail).not.toContain("/bin/tar");
      expect(issue.cause).toBe(tarError);

      for (const controlName of ["dist\tb", "dist\nb"] as const) {
        const missingControl = path.join(cwd, controlName);
        const controlError = yield* runTarProbe(missingControl);
        expect(controlError).not.toBeNull();
        const controlIssue = formatDirectoryMetadataProbeFailure({
          probe: "directory metadata inspection",
          pairs: [
            { source: missingDir, target: path.join(root, "saved", "dist") },
            { source: missingControl, target: path.join(root, "saved", controlName) },
          ],
          relativePaths: ["dist", controlName],
          cause: controlError,
        });
        expect(controlIssue.relativePath).toBe(controlName);
        expect(controlIssue.detail).toContain(JSON.stringify(controlName));
        expect(controlIssue.detail).toContain("No such file or directory");
        expect(controlIssue.remedy).not.toContain('"dist"');
      }

      const missingPhraseDir = path.join(cwd, "permission denied");
      const phraseError = yield* runTarProbe(missingPhraseDir);
      expect(phraseError).not.toBeNull();
      const phraseIssue = formatDirectoryMetadataProbeFailure({
        probe: "directory metadata inspection",
        pairs: [
          { source: missingPhraseDir, target: path.join(root, "saved", "permission denied") },
        ],
        relativePaths: ["permission denied"],
        cause: phraseError,
      });
      expect(phraseIssue.relativePath).toBe("permission denied");
      expect(phraseIssue.detail).toBe(
        'directory metadata inspection for "permission denied" failed (No such file or directory)',
      );

      // Real GNU tar with --no-unquote disambiguates sibling `dist` vs `dist: Cannot stat`,
      // `dist<TAB>b` vs literal `dist\\tb`, and literal `dist: Permission denied`.
      const distVsCannotStatError = yield* runTarProbe(path.join(cwd, "dist"));
      expect(distVsCannotStatError).not.toBeNull();
      const distVsCannotStat = formatDirectoryMetadataProbeFailure({
        probe: "directory metadata inspection",
        pairs: [
          { source: path.join(cwd, "dist"), target: path.join(root, "saved", "dist") },
          {
            source: path.join(cwd, "dist: Cannot stat"),
            target: path.join(root, "saved", "dist: Cannot stat"),
          },
        ],
        relativePaths: ["dist", "dist: Cannot stat"],
        cause: distVsCannotStatError,
      });
      expect(distVsCannotStat.relativePath).toBe("dist");
      expect(distVsCannotStat.detail).toBe(
        'directory metadata inspection for "dist" failed (No such file or directory)',
      );

      const tabError = yield* runTarProbe(path.join(cwd, "dist\tb"));
      expect(tabError).not.toBeNull();
      const tabVsLit = formatDirectoryMetadataProbeFailure({
        probe: "directory metadata inspection",
        pairs: [
          { source: path.join(cwd, "dist\tb"), target: path.join(root, "saved", "dist\tb") },
          { source: path.join(cwd, "dist\\tb"), target: path.join(root, "saved", "dist\\tb") },
        ],
        relativePaths: ["dist\tb", "dist\\tb"],
        cause: tabError,
      });
      expect(tabVsLit.relativePath).toBe("dist\tb");

      const literalBackslashError = yield* runTarProbe(path.join(cwd, "dist\\tb"));
      expect(literalBackslashError).not.toBeNull();
      const litVsTab = formatDirectoryMetadataProbeFailure({
        probe: "directory metadata inspection",
        pairs: [
          { source: path.join(cwd, "dist\tb"), target: path.join(root, "saved", "dist\tb") },
          { source: path.join(cwd, "dist\\tb"), target: path.join(root, "saved", "dist\\tb") },
        ],
        relativePaths: ["dist\tb", "dist\\tb"],
        cause: literalBackslashError,
      });
      expect(litVsTab.relativePath).toBe("dist\\tb");

      const colonError = yield* runTarProbe(path.join(cwd, "dist: Permission denied"));
      expect(colonError).not.toBeNull();
      const colonIssue = formatDirectoryMetadataProbeFailure({
        probe: "directory metadata inspection",
        pairs: [
          { source: path.join(cwd, "dist"), target: path.join(root, "saved", "dist") },
          {
            source: path.join(cwd, "dist: Permission denied"),
            target: path.join(root, "saved", "dist: Permission denied"),
          },
        ],
        relativePaths: ["dist", "dist: Permission denied"],
        cause: colonError,
      });
      expect(colonIssue.relativePath).toBe("dist: Permission denied");
      expect(colonIssue.detail).toBe(
        'directory metadata inspection for "dist: Permission denied" failed (No such file or directory)',
      );
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "preserves literal POSIX backslashes through hard-link and forced independent-copy receipts and symlink aliases across batches",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout } = fixture;
      const dist = path.join(checkout, "dist");
      const dirA = path.join(dist, "dir-a");
      const dirB = path.join(dist, "dir-b");
      yield* fs.makeDirectory(dirA, { recursive: true });
      yield* fs.makeDirectory(dirB, { recursive: true });
      const literalFile = path.join(dist, "a\\b.txt");
      yield* fs.writeFileString(literalFile, "literal backslash contents");
      const literalLink = path.join(dist, "link\\name");
      yield* fs.symlink("a\\b.txt", literalLink);

      // 65 hard-linked aliases of one symlink across two directories span the 64-entry batch boundary.
      const firstAlias = path.join(dirA, "alias-0");
      yield* fs.symlink("../a\\b.txt", firstAlias);
      for (let index = 1; index <= 63; index++) {
        yield* fs.link(firstAlias, path.join(dirA, `alias-${index}`));
      }
      yield* fs.link(firstAlias, path.join(dirB, "alias-64"));

      const queued = yield* queueRelease(fixture, "finished", { saveIgnored: true });
      expect(queued.savedFiles).toBeTruthy();
      expect(yield* fs.readFileString(path.join(queued.savedFiles!, "dist", "a\\b.txt"))).toBe(
        "literal backslash contents",
      );
      expect(yield* fs.exists(path.join(queued.savedFiles!, "dist", "link\\name"))).toBe(true);
      expect(yield* fs.exists(path.join(queued.savedFiles!, "dist", "dir-b", "alias-64"))).toBe(
        true,
      );
      const request = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(request, project)).toBeNull();

      // Forcing independent copies must also serialize and verify literal POSIX backslashes in SavedCopy.names.
      const store = yield* WorktreeOwnershipStore;
      yield* store.withdrawRelease({ worktreePath: checkout });
      const copied = yield* queueRelease(fixture, "finished-copy", { saveIgnored: true }).pipe(
        Effect.provideService(BackupLinks, {
          limit: async () => 1n,
          link: NodeFSP.link,
        }),
      );
      expect(copied.independentCopies).toBeGreaterThan(0);
      const copiedRequest = yield* readQueuedRequest(checkout);
      expect(
        copiedRequest.savedCopiesV1?.some((copy) => copy.names.includes("dist/a\\b.txt")),
      ).toBe(true);
      expect(yield* releaseHold(copiedRequest, project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.effect.skipIf(isWindowsHost)(
  "aborts delayed symlink re-inspection on batch and inventory timeouts before mutating setup-proof symlinks",
  () =>
    Effect.gen(function* () {
      for (const deadlineKind of ["batch", "inventory"] as const) {
        const fixture = yield* sealedCheckout();
        const { path, project, checkout } = fixture;
        const envLink = path.join(checkout, ".env");
        const originalCtimeNs = (yield* Effect.promise(() =>
          NodeFSP.lstat(envLink, { bigint: true }),
        )).ctimeNs;
        const entered = Promise.withResolvers<void>();
        const releaseLstat = Promise.withResolvers<void>();
        let envReinspectCalls = 0;
        const linkedSources: string[] = [];

        const fiber = yield* Effect.forkChild(
          Effect.flip(
            queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
              Effect.provideService(BackupLinks, {
                limit: async () => 10n,
                link: (async (from, to) => {
                  linkedSources.push(String(from));
                  return NodeFSP.link(from, to);
                }) as typeof NodeFSP.link,
                lstat: (async (target, options) => {
                  if (String(target) === envLink) {
                    envReinspectCalls++;
                    entered.resolve();
                    await releaseLstat.promise;
                  }
                  return NodeFSP.lstat(target, options as never);
                }) as typeof NodeFSP.lstat,
              }),
              Effect.provideService(
                WorktreeBackupBatchTimeout,
                deadlineKind === "batch" ? "10 seconds" : Duration.infinity,
              ),
              Effect.provideService(
                WorktreeBackupInventoryTimeout,
                deadlineKind === "inventory" ? "10 seconds" : Duration.infinity,
              ),
            ),
          ),
        );
        yield* Effect.promise(() => entered.promise);
        yield* TestClock.adjust("11 seconds");
        releaseLstat.resolve();
        const failure = yield* Fiber.join(fiber);
        expect(failure._tag).toBe("WorktreeBackupError");
        expect(failure.message).toMatch(/timed out/);
        expect(envReinspectCalls).toBe(1);
        expect(linkedSources.includes(envLink)).toBe(false);
        expect(
          (yield* Effect.promise(() => NodeFSP.lstat(envLink, { bigint: true }))).ctimeNs,
        ).toBe(originalCtimeNs);

        yield* queueRelease(fixture, "finished", { saveIgnored: false });
        const request = yield* readQueuedRequest(checkout);
        expect(yield* releaseHold(request, project)).toBeNull();
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "attributes multi-root setup cache failures to the failing cache root across capture and recovery",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, root, project, checkout, modules } = fixture;
      const stateDir = path.join(root, "state");
      const cacheA = path.join(modules, ".cache");
      const cacheB = path.join(modules, ".vite");
      yield* fs.makeDirectory(cacheA, { recursive: true });
      yield* fs.makeDirectory(cacheB, { recursive: true });
      yield* fs.writeFileString(path.join(cacheA, "ok.txt"), "ok");
      yield* fs.writeFileString(path.join(cacheB, "bad.txt"), "bad");

      // 1. Capture-time failure on .vite (not .cache) must name node_modules/.vite.
      const releaseDirPrefix = path.join(stateDir, WORKTREE_RELEASE_DIRECTORY) + NodePath.sep;
      const captureFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: false }).pipe(
          Effect.provideService(BackupLinks, {
            limit: async () => 10n,
            link: NodeFSP.link,
            lstat: (async (target, options) => {
              const text = String(target);
              if (
                text.startsWith(releaseDirPrefix) &&
                text.endsWith(path.join("node_modules", ".vite", "bad.txt"))
              ) {
                throw Object.assign(
                  new Error(`ENOENT: no such file or directory, lstat '${text}'`),
                  {
                    code: "ENOENT",
                  },
                );
              }
              return NodeFSP.lstat(target, options as never);
            }) as typeof NodeFSP.lstat,
          }),
        ),
      );
      expect(captureFailure._tag).toBe("WorktreeBackupError");
      expect(captureFailure.message).toContain('"node_modules/.vite/bad.txt"');
      expect(captureFailure.message).not.toContain(".cache");
      expect(captureFailure.message).not.toContain(stateDir);

      // 2. Indeterminate timeout must not blame the first cache root.
      const timeoutFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: false }).pipe(
          Effect.provideService(WorktreeBackupCacheTimeout, Duration.zero),
        ),
      );
      expect(timeoutFailure._tag).toBe("WorktreeBackupError");
      expect(timeoutFailure.message).toContain("preserved setup cache verification timed out");
      expect(timeoutFailure.message).not.toContain(".cache");
      expect(timeoutFailure.message).not.toContain(".vite");

      // 3. Recovery-time failure on .vite after idle cleanup must also attribute node_modules/.vite.
      yield* queueRelease(fixture, "finished", { saveIgnored: false });
      const request = yield* readQueuedRequest(checkout);
      const store = yield* WorktreeOwnershipStore;
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      yield* fs.remove(modules, { recursive: true });
      yield* fs.remove(path.join(request.savedFiles!, "node_modules", ".vite"), {
        recursive: true,
      });
      const backupDirectory = path.join(stateDir, WORKTREE_RELEASE_DIRECTORY);
      const recoveryFailure = yield* Effect.flip(
        recoverInterruptedWorktree(checkout, project, "feature", {
          original: { ...request, backupDirectory },
        }),
      );
      expect(recoveryFailure._tag).toBe("GitCommandError");
      if (recoveryFailure._tag !== "GitCommandError")
        expect.unreachable("expected GitCommandError");
      expect(recoveryFailure.detail).toContain('"node_modules/.vite"');
      expect(recoveryFailure.detail).not.toContain(".cache");
      expect(recoveryFailure.detail).not.toContain(checkout);
      expect(recoveryFailure.detail).not.toContain(request.savedFiles!);
      expect(recoveryFailure.cause).toBeDefined();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("save-ignored inventory refusal names the specific undecodable sibling filename", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, checkout } = fixture;
    const dist = path.join(checkout, "dist");
    yield* fs.makeDirectory(dist, { recursive: true });
    yield* fs.writeFileString(path.join(dist, "alpha.txt"), "ok");
    yield* fs.writeFileString(path.join(dist, "cache-\uFFFD.1"), "bad");
    yield* fs.writeFileString(path.join(dist, "omega.txt"), "ok");
    const failure = yield* Effect.flip(queueRelease(fixture, "finished", { saveIgnored: true }));
    expect(failure._tag).toBe("WorktreeBackupError");
    expect(failure.message).toMatch(/^Could not safely inspect all ignored files:/);
    expect(failure.message).toContain('undecodable filename at "dist/cache-\\ufffd.1"');
    expect(failure.message).not.toContain(checkout);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.effect(
  "normalizes disappearing backup directory and inventory timeout errors into WorktreeBackupError without leaking paths",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout, root } = fixture;
      const stateDir = path.join(root, "state");
      const dist = path.join(checkout, "dist");
      yield* fs.makeDirectory(dist, { recursive: true });
      yield* fs.writeFileString(path.join(dist, "bundle.js"), "output");

      const disappearingFs = FileSystem.makeNoop({
        ...fs,
        makeTempDirectory: (options) =>
          fs
            .makeTempDirectory(options)
            .pipe(Effect.tap((created) => fs.remove(created, { recursive: true }))),
      });
      const missingDirFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, disappearingFs),
        ),
      );
      expect(missingDirFailure._tag).toBe("WorktreeBackupError");
      expect(missingDirFailure.message).toMatch(
        /^Could not safely inspect all ignored files: backup directory could not be inspected/,
      );
      expect(missingDirFailure.message).not.toContain(stateDir);
      expect(missingDirFailure.message).not.toContain(checkout);

      const saving = Promise.withResolvers<void>();
      const timedOutRelease = yield* Effect.forkChild(
        Effect.flip(
          queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
            Effect.provideService(WorktreeBackupBatchTimeout, Duration.infinity),
            Effect.provideService(WorktreeBackupInventoryTimeout, "10 seconds"),
            Effect.provideService(BackupLinks, {
              link: NodeFSP.link,
              limit: async (_, signal) =>
                new Promise<bigint>((_, reject) => {
                  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                  saving.resolve();
                }),
            }),
          ),
        ),
      );
      // The limit also covers the inventory before this step, so it may only pass from here on.
      yield* Effect.promise(() => saving.promise);
      yield* TestClock.adjust("11 seconds");
      const inventoryTimeoutFailure = yield* Fiber.join(timedOutRelease);
      expect(inventoryTimeoutFailure._tag).toBe("WorktreeBackupError");
      // The time ran out while saving files, so no inventory entry is to blame.
      expect(inventoryTimeoutFailure.message).toMatch(
        /^Could not preserve ignored files by hard link or independent copy: saving ignored files timed out\. /,
      );
      expect(inventoryTimeoutFailure.message).not.toContain(stateDir);
      expect(inventoryTimeoutFailure.message).not.toContain(checkout);

      const batchTimeoutFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
          Effect.provideService(WorktreeBackupBatchTimeout, Duration.zero),
          Effect.provideService(WorktreeBackupInventoryTimeout, Duration.infinity),
        ),
      );
      expect(batchTimeoutFailure._tag).toBe("WorktreeBackupError");
      expect(batchTimeoutFailure.message).toMatch(
        /^Could not safely inspect all ignored files: timed out inspecting ignored entries near "/,
      );
      expect(batchTimeoutFailure.message).not.toContain(stateDir);
      expect(batchTimeoutFailure.message).not.toContain(checkout);

      // Late regular-file capture failure also leaves setup proof valid for ordinary release once dist is removed.
      const captureFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }).pipe(
          Effect.provideService(BackupLinks, {
            limit: async () => 10n,
            link: async () => {
              throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
            },
          }),
        ),
      );
      expect(captureFailure._tag).toBe("WorktreeBackupError");
      expect(captureFailure.message).toMatch(
        /^Could not preserve ignored files by hard link or independent copy: could not back up "[^"]+" \(ENOSPC\)\. Free disk space on the volume that holds the T3 home, then retry release-worktree with --save-ignored\.$/,
      );

      // Setup-cache digest timeout is normalized into WorktreeBackupError without leaking paths.
      const cacheDir = path.join(fixture.modules, ".vite-temp");
      yield* fs.makeDirectory(cacheDir, { recursive: true });
      yield* fs.writeFileString(path.join(cacheDir, "cache.json"), "{}");
      const cacheTimeoutFailure = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: false }).pipe(
          Effect.provideService(WorktreeBackupCacheTimeout, Duration.zero),
        ),
      );
      expect(cacheTimeoutFailure._tag).toBe("WorktreeBackupError");
      expect(cacheTimeoutFailure.message).toMatch(
        /^Could not safely inspect all ignored files: preserved setup cache verification timed out/,
      );
      expect(cacheTimeoutFailure.message).not.toContain(stateDir);
      expect(cacheTimeoutFailure.message).not.toContain(checkout);

      // Clearing extra ignored directories after inventory timeout, capture failure, and cache timeout
      // leaves the sealed setup proof intact so ordinary release passes releaseHold.
      yield* fs.remove(path.join(checkout, "dist"), { recursive: true });
      yield* fs.remove(cacheDir, { recursive: true });
      yield* queueRelease(fixture, "finished", { saveIgnored: false });
      const ordinaryRequest = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(ordinaryRequest, fixture.project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "clearing dev-only nested repositories and extra build caches lets a verified checkout pass releaseHold with --no-save-ignored",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout } = fixture;

      // Extra ignored output outside .t3 still runs inventory even on --no-save-ignored.
      const extraRepo = path.join(checkout, "dist", "target", "sub");
      yield* fs.makeDirectory(path.join(extraRepo, ".git"), { recursive: true });
      const extraSaveIgnoredRefusal = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }),
      );
      expect(extraSaveIgnoredRefusal._tag).toBe("WorktreeBackupError");
      expect(extraSaveIgnoredRefusal.message).toContain("dist/target/sub");
      const extraOrdinaryRefusal = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: false }),
      );
      expect(extraOrdinaryRefusal._tag).toBe("WorktreeBackupError");
      expect(extraOrdinaryRefusal.message).toContain("dist/target/sub");
      yield* fs.remove(path.join(checkout, "dist"), { recursive: true });

      // Additional entries under .t3 invalidate the setup proof, so --no-save-ignored queues but releaseHold still holds.
      const nested = path.join(checkout, ".t3", "provider-homes", "codex", ".tmp", "plugins");
      yield* fs.makeDirectory(path.join(nested, ".git"), { recursive: true });
      const devSaveIgnoredRefusal = yield* Effect.flip(
        queueRelease(fixture, "finished", { saveIgnored: true }),
      );
      expect(devSaveIgnoredRefusal._tag).toBe("WorktreeBackupError");
      expect(devSaveIgnoredRefusal.message).toContain(".t3/provider-homes/codex/.tmp/plugins");
      yield* queueRelease(fixture, "finished", { saveIgnored: false });
      const heldRequest = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(heldRequest, project)).not.toBeNull();

      // After clearing the offending dev directory, ordinary release passes releaseHold.
      yield* fs.remove(path.join(checkout, ".t3", "provider-homes"), { recursive: true });
      yield* queueRelease(fixture, "finished", { saveIgnored: false });
      const request = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(request, project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "recoverInterruptedWorktree keeps sanitized detail and cause when saved backup verification fails",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, root, project, checkout } = fixture;
      const generated = path.join(checkout, "dist");
      yield* fs.makeDirectory(generated, { recursive: true });
      yield* fs.writeFileString(path.join(generated, "bundle.js"), "built");
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      if (isLinuxHost) {
        yield* Effect.promise(() =>
          runFile("python3", [
            "-c",
            "import os, sys; os.setxattr(sys.argv[1], 'user.recovery_test', b'secret-body')",
            generated,
          ]),
        );
      } else if (isDarwinHost) {
        yield* Effect.promise(() =>
          runFile("/usr/bin/xattr", ["-w", "com.example.recovery_test", "secret-body", generated]),
        );
      }
      const backupDirectory = path.join(root, "state", WORKTREE_RELEASE_DIRECTORY);
      const failure = yield* Effect.flip(
        recoverInterruptedWorktree(checkout, project, "feature", {
          original: { ...request, backupDirectory },
        }),
      );
      expect(failure._tag).toBe("GitCommandError");
      if (failure._tag !== "GitCommandError") expect.unreachable("expected GitCommandError");
      expect(failure.detail).toContain("The original checkout no longer matches its saved files:");
      expect(failure.detail).toContain('"dist"');
      expect(failure.detail).not.toContain(checkout);
      expect(failure.detail).not.toContain(request.savedFiles!);
      expect(failure.detail).not.toContain("secret-body");
      expect(failure.cause).toBeDefined();

      // Malformed setup proof redacts JSON content across queue logs, releaseHold, and interrupted recovery.
      yield* fs.writeFileString(
        path.join(fixture.admin, setupProofName),
        '{"secret_proof_token": malformed',
      );
      const logged: string[] = [];
      const captureLogger = Logger.layer(
        [
          Logger.make(({ message }) => {
            logged.push(JSON.stringify(message));
          }),
        ],
        { mergeWithExisting: false },
      );
      const hold = yield* releaseHold(request, project);
      expect(hold).toContain("setup proof is malformed");
      expect(hold).not.toContain("secret_proof_token");
      expect(hold).not.toContain(checkout);
      expect(hold).not.toContain(fixture.admin);

      const malformedFailure = yield* Effect.flip(
        recoverInterruptedWorktree(checkout, project, "feature", {
          original: { ...request, backupDirectory },
        }),
      );
      expect(malformedFailure._tag).toBe("GitCommandError");
      if (malformedFailure._tag !== "GitCommandError")
        expect.unreachable("expected GitCommandError");
      expect(malformedFailure.detail).toContain("setup proof is malformed");
      expect(malformedFailure.detail).not.toContain("secret_proof_token");
      expect(malformedFailure.detail).not.toContain(checkout);
      expect(malformedFailure.detail).not.toContain(fixture.admin);
      expect(malformedFailure.cause).toBeDefined();

      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "active",
        releaseStage: null,
        requestJson: null,
        holdReason: null,
      });
      yield* queueRelease(fixture, "finished-malformed", { saveIgnored: false }).pipe(
        Effect.provide(captureLogger),
      );
      const setupLogs = logged.filter((entry) =>
        entry.includes("Setup output could not be captured for a worktree release"),
      );
      expect(setupLogs.length).toBeGreaterThan(0);
      for (const entry of setupLogs) {
        expect(entry).toContain("setup proof is malformed");
        expect(entry).not.toContain("secret_proof_token");
        expect(entry).not.toContain(checkout);
        expect(entry).not.toContain(fixture.admin);
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it("remedies do not interpolate shell metacharacters from paths or attribute names into commands", () => {
  const shellDir = "dist/$BUILD/`id`";
  const darwinShellAttr = [
    `drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /wt/${shellDir}`,
    "\tcom.example.$(touch pwn)\t 10",
    "\tcom.apple.provenance\t 11",
    `drwxr-xr-x@ 2 501 20 - 64 Dec 20 12:00 /saved/${shellDir}`,
    "\tcom.apple.provenance\t 11",
  ].join("\n");
  try {
    parseDarwinDirectoryListing(darwinShellAttr, [shellDir]);
    expect.unreachable("expected extra extended attribute failure");
  } catch (error) {
    const issue = error as { detail?: string; remedy?: string };
    expect(issue.detail).toContain(shellDir);
    expect(issue.detail).toContain("com.example.$(touch pwn)");
    expect(issue.remedy).toContain("xattr -d");
    expect(issue.remedy).not.toContain(`xattr -d com.example.`);
    expect(issue.remedy).not.toContain(`xattr -d "`);
  }

  const darwinAcl = [
    `drwxr-xr-x+ 2 501 20 - 64 Dec 20 12:00 /wt/${shellDir}`,
    " 0: group:everyone allow readattr",
    `drwxr-xr-x  2 501 20 - 64 Dec 20 12:00 /saved/${shellDir}`,
  ].join("\n");
  try {
    parseDarwinDirectoryListing(darwinAcl, [shellDir]);
    expect.unreachable("expected directory ACL failure");
  } catch (error) {
    const issue = error as { remedy?: string };
    expect(issue.remedy).toContain("chmod -N");
    expect(issue.remedy).not.toContain(`chmod -N "`);
  }
});
