// @effect-diagnostics nodeBuiltinImport:off
import * as NodeUtil from "node:util";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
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
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  setupProofName,
  writeSetupProof,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import {
  WORKTREE_RELEASE_EXIT_CODES,
  WorktreeReleaseHeldError,
  WorktreeReleaseRefusedError,
  decodeReleaseRequest,
  releasePath,
  worktreeReleaseName,
} from "../workspace/worktreeRelease.ts";
import { getWorkspaceInDatabase } from "../workspace/WorktreeOwnershipStore.ts";
import { makeReleaseDatabase } from "../workspace/worktreeReleaseDatabase.testkit.ts";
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
  "start resolves home-relative project paths while preserving ids and relative paths",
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
      const nestedRoot = path.join(workspaceRoot, "nested");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(cwd);
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: ProjectId.make("home-project"), title: "Home", workspaceRoot: home },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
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
  TestConsole.layer,
);

const releaseCliFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* releasePath(yield* makeTmpDir("thread-release-cli-"));
  const repo = path.join(temp, "primary");
  const { initialBranch } = yield* initRepoWithCommit(repo);
  const durableRef = "refs/heads/" + initialBranch;
  const baseDir = path.join(temp, "server");
  const { stateDir, dbPath, worktreesDir } = yield* deriveServerPaths(baseDir, undefined);
  const checkout = path.join(worktreesDir, "primary", "finished checkout");
  yield* fs.makeDirectory(path.dirname(checkout), { recursive: true });
  yield* git(repo, ["worktree", "add", "-b", "finished", checkout]);
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const { db, ...rows } = yield* makeReleaseDatabase(dbPath);
  rows.project("project", repo);
  const bind = (
    id: string,
    spelling: string,
    parentId: string | null = null,
    archived = false,
    options?: {
      readonly branch?: string;
      readonly runId?: string;
      readonly status?: string;
    },
  ) => {
    const runId = options?.runId ?? id + "-run";
    const status = options?.status ?? "completed";
    rows.thread({
      threadId: id,
      projectId: "project",
      payload: {
        branch: options?.branch ?? "finished",
        lineage: {
          rootThreadId: parentId ?? id,
          parentThreadId: parentId,
          relationshipToParent: parentId === null ? null : "subagent",
        },
        archivedAt: archived ? "2026-01-01T00:00:00Z" : null,
        worktreePath: spelling,
        status,
        latestRunId: runId,
      },
    });
    rows.run({ threadId: id, runId, status });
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
    repo,
    checkout,
    baseDir,
    db,
    rows,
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

    assert.instanceOf(yield* Effect.flip(issue("root")), WorktreeReleaseRefusedError);
    assert.isFalse(yield* fs.exists(requestFile));
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    bind("root", ownerCheckout, null);
    bind("child", childCheckout, "root", true);
    assert.instanceOf(
      yield* Effect.flip(issue("child", childCheckout)),
      WorktreeReleaseRefusedError,
    );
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
    assert.instanceOf(yield* Effect.flip(issue("root")), WorktreeReleaseRefusedError);
    assert.deepStrictEqual(yield* request, approved);
    db.exec(
      "UPDATE orchestration_v2_projection_threads SET deleted_at='closed' WHERE thread_id IN ('child','unrelated')",
    );
    assert.instanceOf(yield* Effect.flip(issue("unrelated")), WorktreeReleaseRefusedError);
    assert.deepStrictEqual(yield* request, approved);
    // The sweep keeps a checkout that deleted owners with runs still name.
    const deletedOwners = yield* Effect.flip(issue("root", ownerCheckout));
    assert.instanceOf(deletedOwners, WorktreeReleaseRefusedError);
    assert.include(
      deletedOwners.holds.map((hold) => hold.code),
      "deleted_owner",
    );
    assert.deepStrictEqual(yield* request, approved);
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree refuses mismatched branch, detached HEAD, path, run, or ended-incomplete run and allows active runs with a note",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { temp, checkout, baseDir, db, dbPath, bind, release, durableRef, request } =
        yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });

      yield* git(checkout, ["switch", "-c", "renamed"]);
      const wrongBranch = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(wrongBranch, WorktreeReleaseRefusedError);
      assert.strictEqual(wrongBranch[Runtime.errorExitCode], WORKTREE_RELEASE_EXIT_CODES.REFUSED);
      assert.include(
        wrongBranch.message,
        "switch the checkout to finished at the same commit, then queue again",
      );
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      yield* git(checkout, ["switch", "--detach", "HEAD"]);
      const detached = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(detached, WorktreeReleaseRefusedError);
      assert.include(
        detached.message,
        "switch the checkout to finished at the same commit, then queue again",
      );
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      yield* git(checkout, ["switch", "finished"]);
      yield* git(checkout, ["branch", "-D", "renamed"]);

      const wrongRun = yield* Effect.flip(
        Command.runWith(threadCommand, { version: "0.0.0" })([
          "release-worktree",
          "owner",
          "--run",
          "stale-run",
          "--worktree",
          checkout,
          "--durable-ref",
          durableRef,
          "--base-dir",
          baseDir,
        ]),
      );
      assert.instanceOf(wrongRun, WorktreeReleaseRefusedError);
      assert.include(wrongRun.message, "run_mismatch");
      assert.include(wrongRun.message, "--run owner-run");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      const otherPath = path.join(temp, "other-checkout");
      bind("other-owner", otherPath, null, false, { branch: "finished", status: "completed" });
      const wrongPath = yield* Effect.flip(release("other-owner", checkout));
      assert.instanceOf(wrongPath, WorktreeReleaseRefusedError);
      assert.include(wrongPath.message, "worktree_path_mismatch");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      for (const endedStatus of ["failed", "cancelled", "interrupted", "rolled_back"] as const) {
        db.prepare(
          "UPDATE orchestration_v2_projection_runs SET status = ? WHERE thread_id = 'owner'",
        ).run(endedStatus);
        const ended = yield* Effect.flip(release("owner", checkout));
        assert.instanceOf(ended, WorktreeReleaseRefusedError);
        assert.include(ended.message, "run_ended_incomplete");
        assert.include(ended.message, endedStatus);
        assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      }

      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL WHERE thread_id = 'owner'",
      ).run();
      yield* release("owner", checkout, "--json");
      const lines = yield* TestConsole.logLines;
      const payload = JSON.parse(String(lines.at(-1))) as {
        readonly status: string;
        readonly queued: boolean;
        readonly removed: boolean;
        readonly waits: ReadonlyArray<{ readonly code: string }>;
      };
      assert.strictEqual(payload.status, "accepted");
      assert.strictEqual(payload.queued, true);
      assert.strictEqual(payload.removed, false);
      assert.deepStrictEqual(
        payload.waits.map((entry) => entry.code),
        ["run_still_active"],
      );
      assert.strictEqual((yield* request).threadId, "owner");
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree refuses releaseHold issues, self-branch --also-durable-ref, and FETCH_HEAD issues, while accepting gc.log",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo, checkout, dbPath, bind, release, request } = yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      const admin = (yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"])).trim();

      const selfAnchor = yield* Effect.flip(
        release("owner", checkout, "--also-durable-ref", "refs/heads/finished"),
      );
      assert.instanceOf(selfAnchor, WorktreeReleaseRefusedError);
      assert.include(selfAnchor.message, "durable_ref_is_worktree_branch");
      assert.include(selfAnchor.message, "refs/archive/finished");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      const unknownMeta = path.join(admin, "owner-notes.txt");
      yield* fs.writeFileString(unknownMeta, "keep me");
      const metaRefusal = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(metaRefusal, WorktreeReleaseRefusedError);
      assert.include(metaRefusal.message, "unknown_admin_metadata");
      assert.include(metaRefusal.message, "owner-notes.txt");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      yield* fs.remove(unknownMeta);

      // Build an unpreserved commit on a side branch and pair it with a missing SHA in FETCH_HEAD.
      yield* git(repo, ["checkout", "-b", "fetched-side"]);
      yield* git(repo, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "secret-commit-body-must-not-leak",
      ]);
      const sideCommit = (yield* gitOutput(repo, ["rev-parse", "HEAD"])).trim();
      const missingSha = "a".repeat(40);
      const fetchHead = path.join(admin, "FETCH_HEAD");
      yield* fs.writeFileString(
        fetchHead,
        `${missingSha}\t\tbranch 'missing' of https://token:secret@example.invalid/repo\n${sideCommit}\t\tbranch 'fetched-side' of https://token:secret@example.invalid/repo\n`,
      );
      const fetchRefusal = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(fetchRefusal, WorktreeReleaseRefusedError);
      assert.deepStrictEqual(
        fetchRefusal.holds.map((hold) => ({ code: hold.code, count: hold.count })),
        [
          { code: "fetch_head_missing_objects", count: 1 },
          { code: "fetch_head_outside_durable_ref", count: 1 },
        ],
      );
      assert.notInclude(fetchRefusal.message, "secret-commit-body-must-not-leak");
      assert.notInclude(fetchRefusal.message, "token:secret");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      yield* fs.remove(fetchHead);

      yield* fs.writeFileString(
        path.join(admin, "gc.log"),
        "warning: There are too many unreachable loose objects; run 'git prune' to remove them.\n",
      );
      yield* release("owner", checkout);
      assert.strictEqual((yield* request).threadId, "owner");
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree exits with code 2 for a stale setup proof and lists all cheap holds together on refusal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo, checkout, baseDir, dbPath, bind, release, durableRef } =
        yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      yield* fs.writeFileString(path.join(repo, ".gitignore"), "node_modules/\n.t3/\n");
      yield* git(repo, ["add", ".gitignore"]);
      yield* git(repo, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "ignore setup",
      ]);
      yield* git(checkout, ["merge", "--ff-only", "HEAD"]);
      yield* git(checkout, ["reset", "--hard", durableRef]);

      const admin = (yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"])).trim();
      yield* fs.makeDirectory(path.join(checkout, "node_modules"), { recursive: true });
      yield* fs.writeFileString(path.join(checkout, "node_modules", "installed.js"), "pkg");
      yield* fs.makeDirectory(path.join(checkout, ".t3"), { recursive: true });
      yield* fs.writeFileString(
        path.join(checkout, ".t3", "setup-done"),
        "1a2b3c4d-1234-4567-8910-1a2b3c4d5e6f\n",
      );
      // Stale setup proof: checkout identity does not match the worktree's .git file.
      yield* fs.writeFileString(
        path.join(admin, setupProofName),
        JSON.stringify({
          root: repo,
          checkout: "v2/999999/1/1/1/1",
          head: (yield* gitOutput(checkout, ["rev-parse", "HEAD"])).trim(),
          marker: "1a2b3c4d-1234-4567-8910-1a2b3c4d5e6f\n",
          modules: { node_modules: "0".repeat(64) },
          links: [],
        }),
        { mode: 0o600 },
      );

      // Multiple cheap holds at once -> refused (exit 1, not queued), listing every hold together.
      yield* git(checkout, ["switch", "-c", "wrong-branch"]);
      const unknownMeta = path.join(admin, "leftover.tmp");
      yield* fs.writeFileString(unknownMeta, "extra");
      const combined = yield* Effect.flip(
        Command.runWith(threadCommand, { version: "0.0.0" })([
          "release-worktree",
          "owner",
          "--run",
          "wrong-run",
          "--worktree",
          checkout,
          "--durable-ref",
          durableRef,
          "--base-dir",
          baseDir,
        ]),
      );
      assert.instanceOf(combined, WorktreeReleaseRefusedError);
      assert.strictEqual(combined[Runtime.errorExitCode], WORKTREE_RELEASE_EXIT_CODES.REFUSED);
      const combinedCodes = new Set(combined.holds.map((hold) => hold.code));
      assert.isTrue(combinedCodes.has("branch_mismatch"));
      assert.isTrue(combinedCodes.has("run_mismatch"));
      assert.isTrue(combinedCodes.has("unknown_admin_metadata"));
      assert.isTrue(combinedCodes.has("stale_setup_proof"));
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      // Clear the hard refusals, leaving only the stale setup proof -> queued with exit code 2.
      yield* fs.remove(unknownMeta);
      yield* git(checkout, ["switch", "finished"]);
      yield* git(checkout, ["branch", "-D", "wrong-branch"]);
      const held = yield* Effect.flip(release("owner", checkout, "--json"));
      assert.instanceOf(held, WorktreeReleaseHeldError);
      assert.strictEqual(held[Runtime.errorExitCode], WORKTREE_RELEASE_EXIT_CODES.QUEUED_HELD);
      assert.deepStrictEqual(
        held.holds.map((entry) => entry.code),
        ["stale_setup_proof"],
      );
      assert.include(held.message, "Unrecognized setup proof");
      const row = yield* getWorkspaceInDatabase(dbPath, checkout);
      assert.strictEqual(row?.releaseStage, "queued");
      assert.include(row?.holdReason ?? "", "Unrecognized setup proof");
      const jsonLines = yield* TestConsole.logLines;
      const heldJson = JSON.parse(String(jsonLines.at(-1))) as {
        readonly status: string;
        readonly queued: boolean;
        readonly removed: boolean;
        readonly holds: ReadonlyArray<{ readonly code: string }>;
      };
      assert.strictEqual(heldJson.status, "held");
      assert.strictEqual(heldJson.queued, true);
      assert.strictEqual(heldJson.removed, false);
      assert.deepStrictEqual(
        heldJson.holds.map((entry) => entry.code),
        ["stale_setup_proof"],
      );
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree counts distinct unpreserved tips rather than traversed commits for local and FETCH_HEAD history",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo, checkout, dbPath, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      const admin = (yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"])).trim();

      // Advance the checkout branch by 5 commits ahead of durableRef -> 1 unpreserved tip, not 5.
      for (let i = 1; i <= 5; i++) {
        yield* git(checkout, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          `local-commit-${i}`,
        ]);
      }
      // Clear reflogs so only HEAD is recorded as a single local tip 5 commits ahead.
      yield* fs.remove(path.join(admin, "logs"), { recursive: true, force: true });

      // Create a side branch 5 commits ahead of durableRef and record only its tip in FETCH_HEAD.
      yield* git(repo, ["checkout", "-b", "side-five"]);
      for (let i = 1; i <= 5; i++) {
        yield* git(repo, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          `side-commit-${i}`,
        ]);
      }
      const sideTip = (yield* gitOutput(repo, ["rev-parse", "HEAD"])).trim();
      yield* fs.writeFileString(
        path.join(admin, "FETCH_HEAD"),
        `${sideTip}\t\tbranch 'side-five' of origin\n`,
      );

      const refused = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(refused, WorktreeReleaseRefusedError);
      assert.deepStrictEqual(
        refused.holds.map((hold) => ({ code: hold.code, count: hold.count })),
        [
          { code: "commits_outside_durable_ref", count: 1 },
          { code: "fetch_head_outside_durable_ref", count: 1 },
        ],
      );
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree refuses missing/deleted projects, missing/unknown run statuses, and converts inspection failures to structured refusal JSON",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { checkout, db, rows, dbPath, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      const admin = (yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"])).trim();

      // Deleted project fails closed at queue time.
      db.prepare("UPDATE projection_projects SET deleted_at = '2026-01-01T00:00:00Z'").run();
      const deletedProject = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(deletedProject, WorktreeReleaseRefusedError);
      assert.include(
        deletedProject.holds.map((hold) => hold.code),
        "project_unavailable",
      );
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      // Missing project row fails closed at queue time.
      db.prepare("DELETE FROM projection_projects").run();
      const missingProject = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(missingProject, WorktreeReleaseRefusedError);
      assert.include(
        missingProject.holds.map((hold) => hold.code),
        "project_unavailable",
      );
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      // Restore project; test NULL and unrecognized authoritative run status.
      const repoRoot = (yield* gitOutput(checkout, ["worktree", "list", "--porcelain"]))
        .split(/\r?\n/)[0]!
        .slice("worktree ".length);
      rows.project("project", repoRoot);
      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = 'mystery_status' WHERE thread_id = 'owner'",
      ).run();
      const unknownStatus = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(unknownStatus, WorktreeReleaseRefusedError);
      assert.include(
        unknownStatus.holds.map((hold) => hold.code),
        "run_status_unknown",
      );
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE thread_id = 'owner'",
      ).run();

      // Missing admin gitdir backpointer + mismatched branch -> structured refusal + JSON with both holds.
      yield* git(checkout, ["switch", "-c", "other-branch"]);
      const gitdirPath = path.join(admin, "gitdir");
      const savedGitdir = yield* fs.readFileString(gitdirPath);
      yield* fs.remove(gitdirPath);
      try {
        const missingBackpointer = yield* Effect.flip(release("owner", checkout, "--json"));
        assert.instanceOf(missingBackpointer, WorktreeReleaseRefusedError);
        const codes = new Set(missingBackpointer.holds.map((hold) => hold.code));
        assert.isTrue(codes.has("branch_mismatch"));
        assert.isTrue(codes.has("registration_mismatch"));
        const lines = yield* TestConsole.logLines;
        const parsed = JSON.parse(String(lines.at(-1))) as {
          readonly status: string;
          readonly queued: boolean;
          readonly holds: ReadonlyArray<{ readonly code: string }>;
        };
        assert.strictEqual(parsed.status, "refused");
        assert.strictEqual(parsed.queued, false);
        assert.include(
          parsed.holds.map((hold) => hold.code),
          "registration_mismatch",
        );
        assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      } finally {
        yield* fs.writeFileString(gitdirPath, savedGitdir);
      }

      // Corrupt Git index + mismatched branch -> structured refusal + JSON with both holds.
      const indexPath = path.join(admin, "index");
      const savedIndex = yield* fs.readFile(indexPath);
      yield* fs.writeFileString(indexPath, "not-a-valid-git-index");
      try {
        const badIndex = yield* Effect.flip(release("owner", checkout, "--json"));
        assert.instanceOf(badIndex, WorktreeReleaseRefusedError);
        const codes = new Set(badIndex.holds.map((hold) => hold.code));
        assert.isTrue(codes.has("branch_mismatch"));
        assert.isTrue(codes.has("index_uninspectable"));
        const lines = yield* TestConsole.logLines;
        const parsed = JSON.parse(String(lines.at(-1))) as {
          readonly status: string;
          readonly holds: ReadonlyArray<{ readonly code: string }>;
        };
        assert.strictEqual(parsed.status, "refused");
        assert.include(
          parsed.holds.map((hold) => hold.code),
          "index_uninspectable",
        );
        assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      } finally {
        yield* fs.writeFile(indexPath, savedIndex);
      }
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree sanitizes setup-proof and setup-output failures and holds in-place proofs even with empty status",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { temp, repo, checkout, dbPath, bind, release, durableRef } = yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      yield* fs.writeFileString(path.join(repo, ".gitignore"), "node_modules/\n.t3/\n");
      yield* git(repo, ["add", ".gitignore"]);
      yield* git(repo, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "ignore setup",
      ]);
      yield* git(checkout, ["reset", "--hard", durableRef]);

      const admin = (yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"])).trim();
      const proofFile = path.join(admin, setupProofName);

      // 1. Malformed JSON proof must not leak raw JSON tokens or host paths into CLI or SQLite.
      const secretFragment = "SUPER_SECRET_JSON_FRAGMENT_TOKEN";
      yield* fs.writeFileString(proofFile, `{invalid:${secretFragment}`, { mode: 0o600 });
      const malformed = yield* Effect.flip(release("owner", checkout, "--json"));
      assert.instanceOf(malformed, WorktreeReleaseHeldError);
      assert.strictEqual(malformed[Runtime.errorExitCode], WORKTREE_RELEASE_EXIT_CODES.QUEUED_HELD);
      assert.include(malformed.message, "malformed setup proof");
      assert.notInclude(malformed.message, secretFragment);
      assert.notInclude(malformed.message, temp);
      const malformedRow = yield* getWorkspaceInDatabase(dbPath, checkout);
      assert.include(malformedRow?.holdReason ?? "", "malformed setup proof");
      assert.notInclude(malformedRow?.holdReason ?? "", secretFragment);
      assert.notInclude(malformedRow?.holdReason ?? "", temp);
      const malformedJson = String((yield* TestConsole.logLines).at(-1));
      assert.notInclude(malformedJson, secretFragment);
      assert.notInclude(malformedJson, temp);
      yield* fs.remove(proofFile);

      // 2. Valid in-place proof with completely empty git status -> exit 2 without --save-ignored,
      // matching sweep semantics, and exit 0 with --save-ignored.
      const realRepo = yield* fs.realPath(repo);
      const gitPointerStat = yield* Effect.promise(() =>
        NodeFSP.lstat(path.join(checkout, ".git"), { bigint: true }),
      );
      const head = (yield* gitOutput(checkout, ["rev-parse", "HEAD"])).trim();
      const marker = "1a2b3c4d-1234-4567-8910-1a2b3c4d5e6f\n";
      yield* Effect.promise(() =>
        writeSetupProof(admin, path.join(admin, "setup-proof.tmp"), {
          root: realRepo,
          checkout: setupFileStamp(gitPointerStat),
          head,
          marker,
          inPlace: true,
          modules: { node_modules: "0".repeat(64) },
          links: [],
        }),
      );
      const inPlaceHeld = yield* Effect.flip(release("owner", checkout, "--json"));
      assert.instanceOf(inPlaceHeld, WorktreeReleaseHeldError);
      assert.strictEqual(
        inPlaceHeld[Runtime.errorExitCode],
        WORKTREE_RELEASE_EXIT_CODES.QUEUED_HELD,
      );
      assert.deepStrictEqual(
        inPlaceHeld.holds.map((hold) => hold.code),
        ["setup_in_place_requires_save_ignored"],
      );
      const inPlaceRow = yield* getWorkspaceInDatabase(dbPath, checkout);
      assert.strictEqual(inPlaceRow?.releaseStage, "queued");
      assert.include(inPlaceRow?.holdReason ?? "", "installed in place");

      // Passing --save-ignored accepts the in-place proof cleanly (exit 0, holdReason cleared).
      yield* release("owner", checkout, "--save-ignored");
      const savedRow = yield* getWorkspaceInDatabase(dbPath, checkout);
      assert.strictEqual(savedRow?.releaseStage, "queued");
      assert.isNull(savedRow?.holdReason);
      yield* fs.remove(proofFile);

      // 3. Valid sealed proof whose .t3 directory is later deleted -> inspectSetupProof throws ENOENT;
      // CLI must report safe setup_output_unverified (exit 2) without leaking host paths.
      yield* fs.makeDirectory(path.join(checkout, "node_modules"), { recursive: true });
      yield* fs.writeFileString(path.join(checkout, "node_modules", "pkg.js"), "export {};\n");
      yield* fs.makeDirectory(path.join(checkout, ".t3"), { recursive: true });
      yield* fs.writeFileString(path.join(checkout, ".t3", "setup-done"), marker);
      const sealed = yield* Effect.promise((signal) =>
        sealSetupTrees(checkout, ["node_modules"], signal),
      );
      const markerMetadataV1 = yield* Effect.promise((signal) =>
        sealSetupMarkers(checkout, "setup-done", signal),
      );
      yield* Effect.promise(() =>
        writeSetupProof(admin, path.join(admin, "setup-proof.tmp"), {
          root: realRepo,
          checkout: setupFileStamp(gitPointerStat),
          head,
          marker,
          ...sealed,
          ...(markerMetadataV1 ? { markerMetadataV1 } : {}),
          links: [],
        }),
      );
      yield* fs.remove(path.join(checkout, ".t3"), { recursive: true });
      const setupCaptureFailed = yield* Effect.flip(release("owner", checkout, "--json"));
      assert.instanceOf(setupCaptureFailed, WorktreeReleaseHeldError);
      assert.strictEqual(
        setupCaptureFailed[Runtime.errorExitCode],
        WORKTREE_RELEASE_EXIT_CODES.QUEUED_HELD,
      );
      assert.deepStrictEqual(
        setupCaptureFailed.holds.map((hold) => hold.code),
        ["setup_output_unverified"],
      );
      assert.include(setupCaptureFailed.message, "filesystem error ENOENT");
      assert.notInclude(setupCaptureFailed.message, temp);
      const captureRow = yield* getWorkspaceInDatabase(dbPath, checkout);
      assert.include(captureRow?.holdReason ?? "", "filesystem error ENOENT");
      assert.notInclude(captureRow?.holdReason ?? "", temp);
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "release-worktree sanitizes unreadable setup proof permissions without leaking host paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { temp, checkout, dbPath, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      const admin = (yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"])).trim();
      const proofFile = path.join(admin, setupProofName);
      yield* fs.writeFileString(proofFile, "{}", { mode: 0o600 });
      yield* Effect.promise(() => NodeFSP.chmod(proofFile, 0o000));
      try {
        const unreadable = yield* Effect.flip(release("owner", checkout, "--json"));
        assert.instanceOf(unreadable, WorktreeReleaseHeldError);
        assert.strictEqual(
          unreadable[Runtime.errorExitCode],
          WORKTREE_RELEASE_EXIT_CODES.QUEUED_HELD,
        );
        assert.deepStrictEqual(
          unreadable.holds.map((hold) => hold.code),
          ["stale_setup_proof"],
        );
        assert.include(unreadable.message, "filesystem error EACCES");
        assert.notInclude(unreadable.message, temp);
        const row = yield* getWorkspaceInDatabase(dbPath, checkout);
        assert.include(row?.holdReason ?? "", "filesystem error EACCES");
        assert.notInclude(row?.holdReason ?? "", temp);
      } finally {
        yield* Effect.promise(() => NodeFSP.chmod(proofFile, 0o600)).pipe(Effect.ignore);
      }
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree aligns silent idle-compaction runs with presented shells, rejects incomplete schemas/merge-base, and hides raw invalid durable refs",
  () =>
    Effect.gen(function* () {
      const { checkout, baseDir, db, rows, dbPath, bind, release, durableRef, request } =
        yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });

      // 1. Invalid durable refs (accidental URLs/tokens) report flag + position without echoing input.
      const urlSecret = "https://user:TOP_SECRET_TOKEN@example.invalid/repo?key=SECRET_QUERY";
      const badGitRefSecret = "refs/heads/bad..SECRET_REF_VALUE";
      const invalidRefs = yield* Effect.flip(
        Command.runWith(threadCommand, { version: "0.0.0" })([
          "release-worktree",
          "owner",
          "--run",
          "owner-run",
          "--worktree",
          checkout,
          "--durable-ref",
          urlSecret,
          "--also-durable-ref",
          badGitRefSecret,
          "--base-dir",
          baseDir,
          "--json",
        ]),
      );
      assert.instanceOf(invalidRefs, WorktreeReleaseRefusedError);
      assert.deepStrictEqual(
        invalidRefs.holds.map((hold) => hold.code),
        ["invalid_durable_ref", "invalid_durable_ref"],
      );
      assert.include(invalidRefs.holds[0]!.reason, "--durable-ref");
      assert.include(invalidRefs.holds[1]!.reason, "--also-durable-ref");
      const invalidRefJson = String((yield* TestConsole.logLines).at(-1));
      for (const secret of ["TOP_SECRET_TOKEN", "SECRET_QUERY", "SECRET_REF_VALUE"]) {
        assert.notInclude(invalidRefs.message, secret);
        assert.notInclude(invalidRefJson, secret);
      }

      // 2. Leading-dash merge-base config fails as structured refusal JSON, not SchemaError.
      yield* git(checkout, ["config", "branch.finished.t3-merge-base", "-bad"]);
      try {
        const badBase = yield* Effect.flip(release("owner", checkout, "--json"));
        assert.instanceOf(badBase, WorktreeReleaseRefusedError);
        assert.include(
          badBase.holds.map((hold) => hold.code),
          "invalid_branch_base",
        );
        const parsed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
          readonly status: string;
          readonly holds: ReadonlyArray<{ readonly code: string }>;
        };
        assert.strictEqual(parsed.status, "refused");
        assert.include(
          parsed.holds.map((hold) => hold.code),
          "invalid_branch_base",
        );
        assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      } finally {
        yield* git(checkout, ["config", "--unset", "branch.finished.t3-merge-base"]);
      }

      // 3. Silent idle-compaction run B after completed run A: refuse B, accept A, note if B is active.
      rows.message({
        messageId: "msg-compact",
        threadId: "owner",
        role: "user",
        payload: { text: "/compact", idleCompaction: { triggeredAt: "2026-01-01T00:02:00Z" } },
      });
      rows.run({
        threadId: "owner",
        runId: "silent-run",
        ordinal: 2,
        status: "completed",
        requestedAt: "2026-01-01T00:02:00.000Z",
        completedAt: "2026-01-01T00:03:00.000Z",
        payload: { userMessageId: "msg-compact" },
      });

      const refusedSilent = yield* Effect.flip(
        Command.runWith(threadCommand, { version: "0.0.0" })([
          "release-worktree",
          "owner",
          "--run",
          "silent-run",
          "--worktree",
          checkout,
          "--durable-ref",
          durableRef,
          "--base-dir",
          baseDir,
        ]),
      );
      assert.instanceOf(refusedSilent, WorktreeReleaseRefusedError);
      assert.include(refusedSilent.message, "run_mismatch");
      assert.include(refusedSilent.message, "--run owner-run");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      // Active silent compaction run still accepts owner-run with a run_still_active note.
      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL WHERE run_id = 'silent-run'",
      ).run();
      yield* release("owner", checkout, "--json");
      const activeSilentJson = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly status: string;
        readonly waits: ReadonlyArray<{ readonly code: string; readonly reason: string }>;
      };
      assert.strictEqual(activeSilentJson.status, "accepted");
      assert.deepStrictEqual(
        activeSilentJson.waits.map((wait) => wait.code),
        ["run_still_active"],
      );
      assert.include(activeSilentJson.waits[0]!.reason, "silent-run");
      assert.strictEqual((yield* request).runId, "owner-run");

      // Failed compaction is NOT silent -> refuses owner-run as mismatched against failed silent-run.
      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = 'failed', completed_at = '2026-01-01T00:04:00.000Z' WHERE run_id = 'silent-run'",
      ).run();
      const failedCompact = yield* Effect.flip(release("owner", checkout));
      assert.instanceOf(failedCompact, WorktreeReleaseRefusedError);
      assert.include(failedCompact.message, "run_mismatch");
      assert.include(failedCompact.message, "silent-run");
      db.prepare("DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'silent-run'").run();

      // 4. A projection or index the sweep reads is missing: refuse instead of guessing the run.
      const incomplete = Effect.fnUntraced(function* (damage: string, repair: string) {
        db.exec(damage);
        const refused = yield* Effect.flip(release("owner", checkout, "--json"));
        db.exec(repair);
        assert.instanceOf(refused, WorktreeReleaseRefusedError);
        assert.include(
          refused.holds.map((hold) => hold.code),
          "server_database_incomplete",
        );
        assert.strictEqual(
          (JSON.parse(String((yield* TestConsole.logLines).at(-1))) as { readonly status: string })
            .status,
          "refused",
        );
      });
      for (const table of [
        "orchestration_v2_projection_messages",
        "orchestration_v2_projection_turn_items",
        "orchestration_v2_projection_subagents",
        "projection_projects",
      ])
        yield* incomplete(
          `ALTER TABLE ${table} RENAME TO ${table}_aside; CREATE TABLE ${table} (only_id TEXT);`,
          `DROP TABLE ${table}; ALTER TABLE ${table}_aside RENAME TO ${table};`,
        );
      const statusIndex = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_runs_thread_status_idx'",
        )
        .get() as { readonly sql: string };
      yield* incomplete(
        "DROP INDEX orchestration_v2_projection_runs_thread_status_idx",
        statusIndex.sql,
      );

      // 5. A projection row SQLite cannot read returns structured refusal JSON, not a defect.
      rows.thread({ threadId: "unreadable", projectId: "project", payload: {} });
      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET payload_json = '{\"worktreePath\":' WHERE thread_id = 'unreadable'",
      ).run();
      const unreadable = yield* Effect.flip(release("owner", checkout, "--json"));
      assert.instanceOf(unreadable, WorktreeReleaseRefusedError);
      assert.include(
        unreadable.holds.map((hold) => hold.code),
        "server_database_unreadable",
      );
      assert.strictEqual(
        (JSON.parse(String((yield* TestConsole.logLines).at(-1))) as { readonly status: string })
          .status,
        "refused",
      );
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree refuses with JSON when SQLite cannot plan a lookup on a same-named partial status index",
  () =>
    Effect.gen(function* () {
      const { temp, checkout, db, dbPath, bind, release } = yield* releaseCliFixture;
      bind("owner", checkout);
      db.exec(`
        DROP INDEX orchestration_v2_projection_runs_thread_status_idx;
        CREATE INDEX orchestration_v2_projection_runs_thread_status_idx
          ON orchestration_v2_projection_runs (thread_id, status) WHERE status = 'running';
      `);
      const linesBefore = (yield* TestConsole.logLines).length;

      const codes = yield* refusalCodes(release("owner", checkout, "--json"));

      assert.include(codes, "server_database_unreadable");
      const document = yield* onlyStdoutDocument(temp, linesBefore);
      assert.strictEqual((document as { readonly status: string }).status, "refused");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live.runIf(isWindowsHost)(
  "release-worktree refuses Windows NTFS alternate data streams in preflight",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo, checkout, dbPath, bind, release, durableRef } = yield* releaseCliFixture;
      bind("owner", checkout, null, false, { branch: "finished", status: "completed" });
      const tracked = path.join(repo, "tracked.txt");
      yield* fs.writeFileString(tracked, "hello\n");
      yield* git(repo, ["add", "tracked.txt"]);
      yield* git(repo, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add tracked file",
      ]);
      yield* git(checkout, ["reset", "--hard", durableRef]);
      yield* fs.writeFileString(path.join(checkout, "tracked.txt") + ":owner-data", "secret");
      const refused = yield* Effect.flip(release("owner", checkout, "--json"));
      assert.instanceOf(refused, WorktreeReleaseRefusedError);
      assert.include(
        refused.holds.map((hold) => hold.code),
        "windows_working_tree_metadata",
      );
      assert.include(refused.message, "private-stream");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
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
          status: first ? "running" : "completed",
          pullRequestCount: 1,
          ...(first ? { pullRequests: [link], openPullRequestCount: 1 } : {}),
        },
        items: first ? [] : [{ position: 199, itemId: "message", type: "assistant_message" }],
        nextPosition: 199,
        hasMore: false,
      });
    }) as ThreadTools["call"];
    const { thread } = yield* readLatestMessages({ call }, threadId, 1);
    assert.strictEqual(thread.status, "completed");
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

it("titles from a long first line without splitting an emoji", () => {
  const title = titleFromMessage(`${"a".repeat(78)}😀 and the rest of a long first line`);
  assert.strictEqual(title, `${"a".repeat(78)}…`);
});

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const gitOutput = Effect.fn("test.gitOutput")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make("git", args, { cwd }));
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
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const releaseRun = (
  fixture: Effect.Success<typeof releaseCliFixture>,
  id: string,
  run: string,
  ...flags: string[]
) =>
  Command.runWith(threadCommand, { version: "0.0.0" })([
    "release-worktree",
    id,
    "--run",
    run,
    "--worktree",
    fixture.checkout,
    "--durable-ref",
    fixture.durableRef,
    "--base-dir",
    fixture.baseDir,
    ...flags,
  ]);

const isReleaseRefusal = Schema.is(WorktreeReleaseRefusedError);

// Scripts parse all of a command's stdout: one JSON document, and no local path a log could carry.
const onlyStdoutDocument = Effect.fnUntraced(function* (localRoot: string, linesBefore: number) {
  const stdout = (yield* TestConsole.logLines).slice(linesBefore).map(String);
  assert.lengthOf(stdout, 1, stdout.join("\n"));
  assert.notInclude(stdout[0], localRoot);
  return JSON.parse(stdout[0]!) as unknown;
});

const refusalCodes = Effect.fnUntraced(function* <A, E, R>(attempt: Effect.Effect<A, E, R>) {
  const refused = yield* Effect.flip(attempt);
  assert.instanceOf(refused, WorktreeReleaseRefusedError);
  return refused.holds.map((hold) => hold.code);
});

it.live("release-worktree presents the completed run, not a later held queued run", () =>
  Effect.gen(function* () {
    const fixture = yield* releaseCliFixture;
    const { checkout, bind, rows, dbPath, request } = fixture;
    bind("owner", checkout);
    rows.run({
      threadId: "owner",
      runId: "held-run",
      ordinal: 2,
      status: "queued",
      requestedAt: "2026-01-01T00:02:00.000Z",
      payload: { queueHeld: true },
    });

    assert.include(yield* refusalCodes(releaseRun(fixture, "owner", "held-run")), "run_mismatch");
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

    yield* releaseRun(fixture, "owner", "owner-run", "--json");
    const accepted = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
      readonly status: string;
      readonly waits: ReadonlyArray<{ readonly code: string; readonly reason: string }>;
    };
    assert.strictEqual(accepted.status, "accepted");
    assert.deepStrictEqual(
      accepted.waits.map((wait) => wait.code),
      ["run_still_active"],
    );
    assert.include(accepted.waits[0]!.reason, "held-run");
    assert.strictEqual((yield* request).runId, "owner-run");
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live("release-worktree presents a completed run whose compaction item failed", () =>
  Effect.gen(function* () {
    const fixture = yield* releaseCliFixture;
    const { checkout, bind, rows, dbPath, request } = fixture;
    bind("owner", checkout);
    rows.message({
      messageId: "msg-compact",
      threadId: "owner",
      role: "user",
      payload: { text: "/compact", idleCompaction: { triggeredAt: "2026-01-01T00:02:00Z" } },
    });
    rows.run({
      threadId: "owner",
      runId: "compact-run",
      ordinal: 2,
      status: "completed",
      requestedAt: "2026-01-01T00:02:00.000Z",
      completedAt: "2026-01-01T00:03:00.000Z",
      payload: { userMessageId: "msg-compact" },
    });
    rows.turnItem({
      turnItemId: "compaction-item",
      threadId: "owner",
      runId: "compact-run",
      type: "compaction",
      status: "failed",
    });

    assert.include(yield* refusalCodes(releaseRun(fixture, "owner", "owner-run")), "run_mismatch");
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    yield* releaseRun(fixture, "owner", "compact-run");
    assert.strictEqual((yield* request).runId, "compact-run");
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live.each([
  {
    name: "before the earlier completion",
    completedAt: "2026-01-01T00:00:30.000Z",
    started: false,
    presented: false,
  },
  {
    name: "at the earlier completion",
    completedAt: "2026-01-01T00:01:00.000Z",
    started: false,
    presented: false,
  },
  {
    name: "after the earlier completion",
    completedAt: "2026-01-01T00:01:30.000Z",
    started: false,
    presented: true,
  },
  {
    name: "started, before the earlier completion",
    completedAt: "2026-01-01T00:00:30.000Z",
    started: true,
    presented: true,
  },
] as const)(
  "release-worktree applies the outlived-cancellation rule to a cancellation ending $name",
  ({ completedAt, started, presented }) =>
    Effect.gen(function* () {
      const fixture = yield* releaseCliFixture;
      const { checkout, bind, rows, dbPath, request } = fixture;
      // owner-run completes at 00:01:00, after the cancelled run was requested.
      bind("owner", checkout);
      rows.run({
        threadId: "owner",
        runId: "cancelled-run",
        ordinal: 2,
        status: "cancelled",
        requestedAt: "2026-01-01T00:00:20.000Z",
        completedAt,
        payload: started ? { startedAt: "2026-01-01T00:00:25.000Z" } : {},
      });

      if (presented) {
        assert.include(
          yield* refusalCodes(releaseRun(fixture, "owner", "owner-run")),
          "run_mismatch",
        );
        assert.include(
          yield* refusalCodes(releaseRun(fixture, "owner", "cancelled-run")),
          "run_ended_incomplete",
        );
        assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
      } else {
        yield* releaseRun(fixture, "owner", "owner-run");
        assert.strictEqual((yield* request).runId, "owner-run");
      }
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live("release-worktree refuses a checkout outside the server's managed worktree folder", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { temp, repo, bind, release, dbPath } = yield* releaseCliFixture;
    const outside = path.join(temp, "outside checkout");
    yield* git(repo, ["worktree", "add", "-b", "outside", outside]);
    bind("outsider", outside, null, false, { branch: "outside" });

    assert.include(yield* refusalCodes(release("outsider", outside)), "worktree_unmanaged");
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, outside));
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live("release-worktree refuses live owners of a checkout inside or around this one", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { checkout, db, bind, release, dbPath } = yield* releaseCliFixture;
    bind("owner", checkout);
    bind("nested", path.join(checkout, "nested"), null, false, { branch: "nested" });
    assert.include(yield* refusalCodes(release("owner", checkout)), "checkout_overlaps_thread");

    db.prepare("DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'nested'").run();
    bind("outer", path.dirname(checkout), null, false, { branch: "outer" });
    assert.include(yield* refusalCodes(release("owner", checkout)), "checkout_overlaps_thread");
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree allows only a closed unused side chat of the owner as a deleted owner",
  () =>
    Effect.gen(function* () {
      const { checkout, db, rows, bind, release, request } = yield* releaseCliFixture;
      bind("owner", checkout);
      const sideChat = (projectId: string) => ({
        id: "side",
        projectId,
        title: "Side chat",
        providerInstanceId: "codex",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "finished",
        worktreePath: checkout,
        activeProviderThreadId: null,
        lineage: {
          rootThreadId: "owner",
          parentThreadId: "owner",
          relationshipToParent: "fork",
          sideChat: true,
        },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archivedAt: null,
        deletedAt: "2026-01-02T00:00:00.000Z",
      });
      rows.thread({
        threadId: "side",
        projectId: "project",
        payload: sideChat("other-project"),
        deletedAt: "2026-01-02T00:00:00.000Z",
      });
      rows.finishedDeletionCleanup("side");
      assert.include(yield* refusalCodes(release("owner", checkout)), "deleted_owner");

      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = 'side'",
      ).run(JSON.stringify(sideChat("project")));
      yield* release("owner", checkout);
      assert.strictEqual((yield* request).runId, "owner-run");
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live(
  "release-worktree reads run times from the selected run and requires a recorded completion",
  () =>
    Effect.gen(function* () {
      const { checkout, db, bind, release, dbPath, request } = yield* releaseCliFixture;
      bind("owner", checkout);
      // Undo restored an older unsettledAt; the run requested after it counts as running since.
      db.prepare(
        `UPDATE orchestration_v2_projection_threads
       SET payload_json = json_set(payload_json, '$.settledOverride', 'active', '$.unsettledAt', '2026-01-01T00:02:00.000Z')
       WHERE thread_id = 'owner'`,
      ).run();
      assert.include(yield* refusalCodes(release("owner", checkout)), "reopened_unrun");
      db.prepare(
        `UPDATE orchestration_v2_projection_runs
       SET requested_at = '2026-01-01T00:05:00.000Z', completed_at = NULL
       WHERE run_id = 'owner-run'`,
      ).run();
      assert.include(yield* refusalCodes(release("owner", checkout)), "run_completion_unrecorded");
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET completed_at = '2026-01-01T00:06:00.000Z' WHERE run_id = 'owner-run'",
      ).run();
      yield* release("owner", checkout);
      assert.strictEqual((yield* request).runId, "owner-run");
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live("release-worktree refuses a delegate whose parked parent has its own checkout", () =>
  Effect.gen(function* () {
    const { checkout, db, rows, bind, release, dbPath } = yield* releaseCliFixture;
    // The parent and delegate name each other as parent, so the ancestor walk must stop.
    rows.thread({
      threadId: "parent",
      projectId: "project",
      payload: {
        branch: "parent-branch",
        worktreePath: null,
        settledOverride: "settled",
        settledReason: "parked",
        lineage: {
          rootThreadId: "parent",
          parentThreadId: "delegate",
          relationshipToParent: "subagent",
        },
      },
    });
    bind("delegate", checkout, "parent");
    assert.include(yield* refusalCodes(release("delegate", checkout)), "work_parked");
    assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));

    db.prepare(
      "UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.settledReason', '$.settledOverride') WHERE thread_id = 'parent'",
    ).run();
    assert.notInclude(
      yield* Effect.flip(release("delegate", checkout)).pipe(
        Effect.map((error) =>
          isReleaseRefusal(error) ? error.holds.map((hold) => hold.code) : [],
        ),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      ),
      "work_parked",
    );
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live.skipIf(isWindowsHost)(
  "release-worktree --save-ignored turns an ignored nested repository into refusal JSON without local paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { temp, repo, checkout, bind, release, dbPath } = yield* releaseCliFixture;
      bind("owner", checkout);
      yield* fs.writeFileString(path.join(repo, ".git", "info", "exclude"), "cache/\n");
      const nested = path.join(checkout, "cache", "nested");
      yield* fs.makeDirectory(path.join(nested, ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(nested, ".git", "HEAD"), "ref: refs/heads/main\n");
      yield* fs.writeFileString(path.join(nested, "data.txt"), "local data\n");

      const linesBefore = (yield* TestConsole.logLines).length;
      const codes = yield* refusalCodes(release("owner", checkout, "--save-ignored", "--json"));
      assert.include(codes, "ignored_files_unsaved");
      const document = yield* onlyStdoutDocument(temp, linesBefore);
      assert.strictEqual((document as { readonly status: string }).status, "refused");
      assert.notInclude(NodeUtil.inspect(yield* TestConsole.errorLines, { depth: null }), temp);
      assert.isNull(yield* getWorkspaceInDatabase(dbPath, checkout));
    }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);

it.live("release-worktree --json prints only its result to stdout under a managed policy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { temp, checkout, bind, release, request } = yield* releaseCliFixture;
    bind("owner", checkout);
    const policyPath = path.join(temp, "managed-policy.json");
    yield* fs.writeFileString(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        organization: "Example Corp",
        settings: { defaultRuntimeMode: { value: "approval-required", locked: false } },
      }),
    );
    const linesBefore = (yield* TestConsole.logLines).length;

    yield* release("owner", checkout, "--json").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
        ),
      ),
    );

    const document = yield* onlyStdoutDocument(temp, linesBefore);
    assert.strictEqual((document as { readonly status: string }).status, "accepted");
    assert.strictEqual((yield* request).threadId, "owner");
  }).pipe(Effect.provide(releaseCliLayer), Effect.scoped),
);
