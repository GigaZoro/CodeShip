// @effect-diagnostics nodeBuiltinImport:off -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { CliError, Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { deriveServerPaths, WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { initRepoWithCommit, layerTest, makeTmpDir } from "../vcs/GitVcsDriverCore.testkit.ts";
import {
  WorktreeBackupBatchTimeout,
  WorktreeBackupCacheTimeout,
  WorktreeBackupInventoryTimeout,
  decodeReleaseRequest,
  releasePath,
  worktreeReleaseName,
} from "../workspace/worktreeRelease.ts";
import { getWorkspaceInDatabase } from "../workspace/WorktreeOwnershipStore.ts";
import {
  latestRunError,
  launchModelSelection,
  readLatestMessages,
  readOutputSchema,
  resolveProject,
  threadCommand,
  type ThreadTools,
  titleFromMessage,
  waitForRun,
} from "./thread.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

it.effect("list includes delegated threads across pages and still leaves out subagents", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          if (tool === "t3_thread_list") {
            const all = args.includeSubagents ? [root, subagent, delegated] : [root];
            const cursor = Number(args.cursor);
            return Effect.succeed({
              structuredContent: {
                projectId,
                currentThreadId: null,
                threads: all.slice(cursor, cursor + 2),
                nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
                total: all.length,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        },
      }),
    );
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]);
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: ProjectId.make("home-project"), title: "Home", workspaceRoot: home },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
        Effect.succeed({
          call: (tool, args) => {
            switch (tool) {
              case "t3_project_list":
                return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
              case "t3_thread_launch":
                return Effect.succeed({
                  structuredContent: { threadId, projectId: args.projectId, runId: null },
                });
              default:
                return Effect.die(`unexpected ${tool} call`);
            }
          },
        }),
      );

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", "home-project"],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect("does not sign in to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-dead-server-" });
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    using session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.die("no session should open"));

    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);

    assert.strictEqual(error._tag, "ThreadServerNotRunningError");
    assert.strictEqual(session.mock.calls.length, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

const releaseCliLayer = Layer.mergeAll(
  layerTest,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);

const releaseCliFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* releasePath(yield* makeTmpDir("thread-release-cli-"));
  const repo = path.join(temp, "primary");
  const { initialBranch } = yield* initRepoWithCommit(repo);
  const durableRef = "refs/heads/" + initialBranch;
  const parent = path.join(temp, "checkouts");
  const checkout = path.join(parent, "finished checkout");
  yield* fs.makeDirectory(parent);
  yield* git(repo, ["worktree", "add", "-b", "finished", checkout]);

  const baseDir = path.join(temp, "server");
  const { stateDir, dbPath } = yield* deriveServerPaths(baseDir, undefined);
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
    (database) => Effect.sync(() => database.close()),
  );
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, payload_json TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (
      thread_id TEXT, run_id TEXT, ordinal INTEGER);
  `);
  const bind = (id: string, spelling: string, parentId: string | null = null, archived = false) => {
    const lineage = {
      rootThreadId: parentId ?? id,
      parentThreadId: parentId,
      relationshipToParent: parentId === null ? null : "subagent",
    };
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?, 'project', ?, NULL)").run(
      id,
      JSON.stringify({
        branch: "finished",
        lineage,
        archivedAt: archived ? "2026-01-01T00:00:00Z" : null,
        worktreePath: spelling,
      }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES(?, ?, 1)").run(id, id + "-run");
  };
  const release = (id: string, spelling: string, ...flags: string[]) =>
    Command.runWith(threadCommand, { version: "0.0.0" })([
      "release-worktree",
      id,
      "--run",
      id + "-run",
      "--worktree",
      spelling,
      "--durable-ref",
      durableRef,
      "--base-dir",
      baseDir,
      ...flags,
    ]);
  const requestFile = path.join(
    stateDir,
    WORKTREE_RELEASE_DIRECTORY,
    worktreeReleaseName(checkout),
  );
  const request = Effect.gen(function* () {
    const row = yield* getWorkspaceInDatabase(dbPath, checkout);
    if (!row?.requestJson) return yield* Effect.die("missing SQLite worktree release record");
    return yield* decodeReleaseRequest(row.requestJson);
  });
  return {
    temp,
    stateDir,
    repo,
    checkout,
    db,
    dbPath,
    bind,
    release,
    durableRef,
    requestFile,
    request,
  };
});

it.live("release-worktree queues an ordinary request when --save-ignored is omitted", () =>
  Effect.gen(function* () {
    const { checkout, bind, release, durableRef, request } = yield* releaseCliFixture;
    bind("owner", checkout);
    yield* release("owner", checkout);
    const queued = yield* request;
    assert.strictEqual(queued.threadId, "owner");
    assert.strictEqual(queued.runId, "owner-run");
    assert.strictEqual(queued.durableRef, durableRef);
    assert.isUndefined(queued.family);
    assert.isUndefined(queued.savedFiles);
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live("release-worktree explains the linked result check and keeps the receipt last", () =>
  Effect.gen(function* () {
    const { checkout, db, bind, release, request } = yield* releaseCliFixture;
    bind("owner", checkout);
    db.prepare(`UPDATE orchestration_v2_projection_threads
      SET payload_json=json_set(payload_json,'$.delegatedFrom',json(?)) WHERE thread_id='owner'`).run(
      JSON.stringify({ environmentId: "laptop", threadId: "parent" }),
    );
    yield* release("owner", checkout);
    const lines = yield* TestConsole.logLines;
    assert.match(String(lines.at(-2)), /peer.*confirm.*result/);
    assert.match(String(lines.at(-1)), /^Queued worktree release in /);
    assert.strictEqual((yield* request).runId, "owner-run");
  }).pipe(Effect.provide(Layer.mergeAll(releaseCliLayer, TestConsole.layer)), Effect.scoped),
);

it.live("release-worktree binds every owner across aliased checkout parents", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { temp, checkout, db, dbPath, bind, release, requestFile, request } =
      yield* releaseCliFixture;
    const alias = path.join(temp, "parent-alias");
    const otherAlias = path.join(temp, "other-parent-alias");
    for (const name of [alias, otherAlias])
      yield* Effect.promise(() => NodeFSP.symlink(path.dirname(checkout), name, "junction"));
    const ownerCheckout = path.join(alias, path.basename(checkout));
    const childCheckout = path.join(otherAlias, path.basename(checkout));
    const issue = (id: string, spelling = checkout) => release(id, spelling, "--no-save-ignored");

    assert.instanceOf(yield* Effect.flip(issue("root")), GitCommandError);
    assert.isFalse(yield* fs.exists(requestFile));
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    bind("root", ownerCheckout, null);
    bind("child", childCheckout, "root", true);
    assert.instanceOf(yield* Effect.flip(issue("child", childCheckout)), GitCommandError);
    assert.isFalse(yield* fs.exists(requestFile));
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    const staleParent = path.join(temp, "former-worktree-parent");
    yield* fs.writeFileString(staleParent, "replacement");
    bind("historical", path.join(staleParent, path.basename(checkout)), null, true);
    yield* issue("root");
    const approved = yield* request;
    assert.deepStrictEqual(
      approved.family?.map((member) => member.threadId),
      ["child", "root"],
    );
    assert.strictEqual(approved.worktreePath, checkout);

    bind("unrelated", checkout, null);
    assert.instanceOf(yield* Effect.flip(issue("root")), GitCommandError);
    assert.deepStrictEqual(yield* request, approved);
    db.exec(
      "UPDATE orchestration_v2_projection_threads SET deleted_at='closed' WHERE thread_id IN ('child','unrelated')",
    );
    assert.instanceOf(yield* Effect.flip(issue("unrelated")), GitCommandError);
    assert.deepStrictEqual(yield* request, approved);
    yield* issue("root", ownerCheckout);
    assert.isUndefined((yield* request).family);
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "release-worktree prints a metadata refusal that names its fix without the umask hint",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { temp, checkout, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout);
      yield* fs.link(path.join(checkout, "README.md"), path.join(temp, "other name"));

      const refusal = yield* Effect.flip(release("owner", checkout));

      assert.deepStrictEqual(
        { tag: refusal._tag, message: refusal.message },
        {
          tag: "ThreadUsageError",
          message:
            'Cannot preserve tracked POSIX metadata. unverified hard links at "README.md". Another name links to the same data: replace it with its own copy (cp -p it to a new name, then move the copy over it). If find -samefile shows that name is an ignored file in the checkout, release with --save-ignored.',
        },
      );
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "release-worktree adds the umask and an inspection hint to a refusal without a named fix",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { checkout, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout);
      const readme = path.join(checkout, "README.md");
      yield* fs.writeFileString(readme, "# staged\n");
      yield* git(checkout, ["add", "README.md"]);
      yield* fs.chmod(readme, 0o600);
      const umask = process.umask().toString(8).padStart(4, "0");

      const refusal = yield* Effect.flip(release("owner", checkout));

      assert.deepStrictEqual(
        { tag: refusal._tag, message: refusal.message },
        {
          tag: "ThreadUsageError",
          message: `Cannot preserve tracked POSIX metadata. Cannot verify the index against HEAD. Check for staged changes. (umask ${umask}). Inspect the checkout and retry release-worktree.`,
        },
      );
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree --save-ignored prints the offending path, failed check, and remedy while keeping cause",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { temp, repo, checkout, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout);
      yield* fs.writeFileString(path.join(repo, ".git/info/exclude"), ".t3/\n");
      const nested = path.join(checkout, ".t3", "provider-homes", "codex", ".tmp", "plugins");
      yield* fs.makeDirectory(path.join(nested, ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(nested, "secret.env"), "never-leak-this-body");

      const refusal = yield* Effect.flip(release("owner", checkout, "--save-ignored"));

      assert.strictEqual(refusal._tag, "ThreadUsageError");
      assert.match(refusal.message, /^Could not safely inspect all ignored files:/);
      assert.include(refusal.message, ".t3/provider-homes/codex/.tmp/plugins");
      assert.match(refusal.message, /nested repository/i);
      assert.include(refusal.message, "--no-save-ignored");
      assert.notInclude(refusal.message, checkout);
      assert.notInclude(refusal.message, temp);
      assert.notInclude(refusal.message, "never-leak-this-body");
      assert.strictEqual(
        refusal._tag === "ThreadUsageError" &&
          refusal.cause instanceof Error &&
          "_tag" in refusal.cause
          ? refusal.cause._tag
          : undefined,
        "WorktreeBackupError",
      );
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree --save-ignored translates backup prep, disappearing backup dir, cleanup warning, and timeout into safe CLI diagnostics",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { temp, stateDir, repo, checkout, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout);
      yield* fs.writeFileString(path.join(repo, ".git/info/exclude"), "dist/\n");
      yield* fs.makeDirectory(path.join(checkout, "dist"), { recursive: true });
      yield* fs.writeFileString(path.join(checkout, "dist", "out.js"), "bundle");

      const logged: string[] = [];
      const captureLogger = Logger.layer(
        [
          Logger.make(({ message }) => {
            logged.push(JSON.stringify(message));
          }),
        ],
        { mergeWithExisting: false },
      );

      // 1. A regular file blocking worktree-releases normalizes fs.makeDirectory into ThreadUsageError.
      const releaseDir = path.join(stateDir, WORKTREE_RELEASE_DIRECTORY);
      yield* fs.writeFileString(releaseDir, "not a directory");
      const blockedPrepRefusal = yield* Effect.flip(
        release("owner", checkout, "--save-ignored").pipe(Effect.provide(captureLogger)),
      );
      assert.strictEqual(blockedPrepRefusal._tag, "ThreadUsageError");
      assert.match(
        blockedPrepRefusal.message,
        /^Could not safely inspect all ignored files: backup directory could not be prepared/,
      );
      assert.notInclude(blockedPrepRefusal.message, temp);
      assert.notInclude(blockedPrepRefusal.message, checkout);
      assert.strictEqual(
        blockedPrepRefusal._tag === "ThreadUsageError" &&
          blockedPrepRefusal.cause instanceof Error &&
          "_tag" in blockedPrepRefusal.cause
          ? blockedPrepRefusal.cause._tag
          : undefined,
        "WorktreeBackupError",
      );
      yield* fs.remove(releaseDir);

      // 2. Disappearing backup directory produces safe ThreadUsageError and no noisy retained-backup warning.
      const disappearingFs = FileSystem.makeNoop({
        ...fs,
        makeTempDirectory: (options) =>
          fs
            .makeTempDirectory(options)
            .pipe(Effect.tap((created) => fs.remove(created, { recursive: true }))),
      });
      const missingDirRefusal = yield* Effect.flip(
        release("owner", checkout, "--save-ignored").pipe(
          Effect.provideService(FileSystem.FileSystem, disappearingFs),
          Effect.provide(captureLogger),
        ),
      );
      assert.strictEqual(missingDirRefusal._tag, "ThreadUsageError");
      assert.match(
        missingDirRefusal.message,
        /^Could not safely inspect all ignored files: backup directory could not be inspected/,
      );
      assert.notInclude(missingDirRefusal.message, temp);
      assert.notInclude(missingDirRefusal.message, checkout);
      assert.strictEqual(
        missingDirRefusal._tag === "ThreadUsageError" &&
          missingDirRefusal.cause instanceof Error &&
          "_tag" in missingDirRefusal.cause
          ? missingDirRefusal.cause._tag
          : undefined,
        "WorktreeBackupError",
      );
      assert.isFalse(
        logged.some((entry) => entry.includes("Retained unpublished worktree backup")),
      );

      // 3. A genuinely retained backup (e.g. symlinked temp dir causing discardUnpublished failure) logs only safe metadata.
      if (!isWindowsHost) {
        const externalTarget = path.join(temp, "redirected-saved-target");
        yield* fs.makeDirectory(externalTarget, { recursive: true });
        const redirectingFs = FileSystem.makeNoop({
          ...fs,
          makeTempDirectory: (options) =>
            fs
              .makeTempDirectory(options)
              .pipe(
                Effect.tap((created) =>
                  fs
                    .remove(created, { recursive: true })
                    .pipe(Effect.andThen(fs.symlink(externalTarget, created))),
                ),
              ),
        });
        const redirectedRefusal = yield* Effect.flip(
          release("owner", checkout, "--save-ignored").pipe(
            Effect.provideService(FileSystem.FileSystem, redirectingFs),
            Effect.provide(captureLogger),
          ),
        );
        assert.strictEqual(redirectedRefusal._tag, "ThreadUsageError");
        assert.include(redirectedRefusal.message, "backup directory path is redirected");
        const warningLogs = logged.filter((entry) =>
          entry.includes("Retained unpublished worktree backup"),
        );
        assert.isAbove(warningLogs.length, 0);
        for (const entry of warningLogs) {
          assert.notInclude(entry, temp);
          assert.notInclude(entry, checkout);
          assert.include(entry, "Backup directory changed");
        }
      }

      // 4. Inventory batch timeout translates cleanly into ThreadUsageError with safe detail.
      const timeoutRefusal = yield* Effect.flip(
        release("owner", checkout, "--save-ignored").pipe(
          Effect.provideService(WorktreeBackupBatchTimeout, Duration.zero),
          Effect.provideService(WorktreeBackupInventoryTimeout, Duration.infinity),
          Effect.provideService(WorktreeBackupCacheTimeout, Duration.infinity),
          Effect.provide(captureLogger),
        ),
      );
      assert.strictEqual(timeoutRefusal._tag, "ThreadUsageError");
      assert.match(
        timeoutRefusal.message,
        /^Could not safely inspect all ignored files: timed out inspecting ignored entries near "/,
      );
      assert.notInclude(timeoutRefusal.message, temp);
      assert.notInclude(timeoutRefusal.message, checkout);
      assert.strictEqual(
        timeoutRefusal._tag === "ThreadUsageError" &&
          timeoutRefusal.cause instanceof Error &&
          "_tag" in timeoutRefusal.cause
          ? timeoutRefusal.cause._tag
          : undefined,
        "WorktreeBackupError",
      );
      for (const entry of logged) {
        assert.notInclude(entry, temp);
        assert.notInclude(entry, checkout);
      }
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 0 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect(
  "--wait keeps its own run's result when another client's later run settles the thread",
  () =>
    Effect.gen(function* () {
      const sentRun = RunId.make("run-2");
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: sentRun, status: "failed" },
            output: { head: "abc" },
          },
        ],
        t3_thread_read: laterRunReads(sentRun, [{ runId: sentRun, type: "user_message" }]),
      });

      assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId, true), {
        type: "ended",
        runId,
        status: "completed",
        output: { head: "abc" },
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("--wait reports its run's result when a later run is the one waiting", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId, status: "completed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), {
      type: "ended",
      runId,
      status: "completed",
    });
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("start rejects a repeated --option before reaching the server", () =>
  Effect.gen(function* () {
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      ".",
      "hi",
      "--provider",
      "codex",
      "--model",
      "gpt-6.1-sol",
      "--option",
      "reasoningEffort=high",
      "--option",
      "reasoningEffort=low",
    ]).pipe(Effect.flip);

    assert.strictEqual(error.message, "--option reasoningEffort is given more than once.");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);

it.effect("--output-schema reads a ~/ path from the home directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-schema-" });
    yield* fs.writeFileString(path.join(home, "schema.json"), '{"type":"object"}');

    const output = yield* readOutputSchema(Option.some("~/schema.json")).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );

    assert.deepStrictEqual(output, { outputSchema: { type: "object" } });
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("a status-only read keeps the exact peer receipt without loading history", () =>
  Effect.gen(function* () {
    let calls = 0;
    const delivery = { runId: "first", confirmed: true };
    const call = (() => {
      calls++;
      return Effect.succeed({
        thread: { itemCount: 500, latestRunId: "first", delegateResultDelivery: delivery },
        items: [],
        hasMore: false,
      });
    }) as ThreadTools["call"];
    const { thread, messages } = yield* readLatestMessages({ call }, threadId, 0);
    assert.deepEqual(thread.delegateResultDelivery, delivery);
    assert.deepEqual(messages, []);
    assert.equal(calls, 1);
  }),
);

it.effect("show retains pull request metadata when reading a later message window", () =>
  Effect.gen(function* () {
    const link = {
      host: "github.com",
      repository: "owner/repo",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      source: "manual",
      state: "open",
      watching: false,
      watchStartedAt: null,
    } as const;
    const call = ((_tool: string, input: unknown) => {
      const args = input as { afterPosition?: number; limit: number };
      const first = args.afterPosition === undefined && args.limit === 1;
      return Effect.succeed({
        thread: {
          itemCount: 200,
          latestRunId: first ? "prior" : "later",
          ...(first ? { delegateResultDelivery: { runId: "prior", confirmed: true } } : {}),
          status: first ? "completed" : "running",
          pullRequestCount: 1,
          ...(first ? { pullRequests: [link], openPullRequestCount: 1 } : {}),
        },
        items: first ? [] : [{ position: 199, itemId: "message", type: "assistant_message" }],
        nextPosition: 199,
        hasMore: false,
      });
    }) as ThreadTools["call"];
    const { thread } = yield* readLatestMessages({ call }, threadId, 1);
    assert.strictEqual(thread.status, "running");
    assert.isUndefined(thread.delegateResultDelivery);
    assert.deepStrictEqual(thread.pullRequests, [link]);
    assert.strictEqual(thread.openPullRequestCount, 1);
  }),
);

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

it.effect("show returns a --messages count larger than one call can spread", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools(Array<string>(200_000).fill("assistant_message"));

    const { messages } = yield* readLatestMessages(tools, threadId, 200_000);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(200_000),
    );
  }),
);

it.effect("show rejects a negative --messages before reaching the server", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-show-messages-" });
    const show = (messages: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "show",
        threadId,
        "--messages",
        messages,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);

    const error = yield* show("-1");
    if (!CliError.isCliError(error) || error._tag !== "ShowHelp") {
      assert.fail(`Expected ShowHelp, got ${String(error)}`);
    }
    const flagError = error.errors[0];
    if (flagError?._tag !== "InvalidValue") {
      assert.fail(`Expected InvalidValue, got ${String(flagError?._tag)}`);
    }
    assert.strictEqual(flagError.option, "messages");
    assert.strictEqual(flagError.value, "-1");
    // Zero is valid: it shows the thread's state with no messages.
    assert.strictEqual((yield* show("0"))._tag, "ThreadServerNotRunningError");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show gives the latest run's last error only when that run did not complete", () =>
  Effect.gen(function* () {
    const page = {
      thread: {},
      items: [
        { itemId: "item-0", runId: RunId.make("run-0"), type: "error", text: "earlier run" },
        { itemId: "item-1", runId, type: "error", text: "first try" },
        { itemId: "item-2", runId, type: "error", text: "Usage limit reached" },
      ],
      nextPosition: null,
      hasMore: false,
    };
    const { tools, calls } = scriptedTools({ t3_thread_read: [page] });

    assert.strictEqual(
      yield* latestRunError(tools, { threadId, status: "failed", latestRunId: runId }),
      "Usage limit reached",
    );
    assert.deepInclude(calls[0]?.args, { view: "activity" });
    for (const status of ["completed", "running", "queued", "idle"] as const) {
      assert.isNull(yield* latestRunError(tools, { threadId, status, latestRunId: runId }), status);
    }
    assert.lengthOf(calls, 1);
  }),
);

it.each([
  ["CR", "\r"],
  ["Unicode line separator", "\u2028"],
  ["Unicode paragraph separator", "\u2029"],
])("uses only the first line of a message with %s line endings", (_name, newline) => {
  assert.strictEqual(titleFromMessage(`Review merge${newline}Check changelog`), "Review merge");
});

it("titles from a long first line without splitting an emoji", () => {
  const title = titleFromMessage(`${"a".repeat(78)}😀 and the rest of a long first line`);
  assert.strictEqual(title, `${"a".repeat(78)}…`);
});

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
