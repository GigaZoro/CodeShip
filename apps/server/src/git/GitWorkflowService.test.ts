import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError, GitManagerError, VcsCheckoutBusyError } from "@t3tools/contracts/git";
import {
  VcsProcessExitError,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";

import { WorkspaceStatFs } from "../resourceTelemetry/HostResources.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { settleRefusals } from "../mcp/settleGate.ts";
import * as RepoWorktreeCapacity from "../peer/RepoWorktreeCapacity.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { observeWorkspaceStarts } from "../workspace/workspaceLease.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

type ActiveTurnWorkspaces = ReadonlyArray<ProjectionStore.ActiveTurnWorkspace>;

const layerActiveTurns = (
  workspaces: () => ActiveTurnWorkspaces = () => [],
  projectRoot: () => string = () => "/unused",
) =>
  Layer.merge(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getActiveTurnWorkspaces: () => Effect.sync(workspaces),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () =>
        Effect.sync(() => Option.some({ workspaceRoot: projectRoot() } as ProjectStore.ProjectRow)),
    }),
  );

const layerUnmergedWork = (
  pullRequest: () => GitManager.GitBranchPullRequest | null = () => null,
) =>
  GitWorkflowService.layer.pipe(
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provide(
      Layer.unwrap(
        GitVcsDriver.GitVcsDriver.pipe(
          Effect.map((driver) =>
            Layer.mock(GitManager.GitManager)({
              branchPullRequest: () => Effect.sync(pullRequest),
              createWorktree: driver.createWorktree,
            }),
          ),
        ),
      ),
    ),
    Layer.provide(layerActiveTurns()),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-unmerged-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

// A repository on main with one commit and no remote, so the check's fetch gives up at once.
const unmergedWorkRepo = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const workflow = yield* GitWorkflowService.GitWorkflowService;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unmerged-" });
  const cwd = `${root}/work`;
  yield* fileSystem.makeDirectory(cwd);
  const git = (dir: string, args: ReadonlyArray<string>) =>
    driver.execute({ operation: "test.setupRepo", cwd: dir, args: [...args] });
  const commit = ["-c", "user.email=t@t", "-c", "user.name=t", "commit"];
  // Empty commits carry no change, so each commit edits a file of its own.
  const change = (name: string) =>
    Effect.gen(function* () {
      yield* fileSystem.writeFileString(`${cwd}/${name}.txt`, name);
      yield* git(cwd, ["add", `${name}.txt`]);
      yield* git(cwd, [...commit, "-m", name]);
    });
  yield* git(cwd, ["init", "-b", "main"]);
  yield* git(cwd, [...commit, "--allow-empty", "-m", "init"]);
  return { root, cwd, git, change, driver, workflow };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect.each([0, 1])(
    "refuses a released worktree before restoring its branch after %i healthy disk checks",
    (healthyReads) => {
      let destinationReads = 0;
      return Effect.gen(function* () {
        const { cwd, root, git, driver, workflow } = yield* unmergedWorkRepo;
        const { commitSha } = yield* driver.resolveCommit({ cwd, revision: "HEAD" });
        const result = yield* workflow
          .createWorktree(
            { cwd, path: root + "/resumed", refName: "main", newRefName: "task" },
            {
              releasedBranch: {
                previousHead: commitSha,
                baseRef: "main",
                durableRefs: ["refs/heads/main"],
                recordedBase: { name: "main", ref: "refs/heads/main", receiptHash: "a".repeat(64) },
              },
            },
          )
          .pipe(Effect.result);
        assert.equal((yield* git(cwd, ["branch", "--list", "task"])).stdout, "");
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.deepInclude(result.failure, { reason: "disk_full", freeBytes: 0 });
      }).pipe(
        Effect.provide(layerUnmergedWork()),
        Effect.provideService(WorkspaceStatFs, async (target) => ({
          blocks: 2 ** 22,
          bsize: 1024,
          bavail: target.endsWith("resumed") && ++destinationReads > healthyReads ? 0 : 2 ** 21,
        })),
        Effect.scoped,
      );
    },
  );

  it.effect("keeps an existing released tip when disk space drops before checkout", () => {
    let reads = 0;
    return Effect.gen(function* () {
      const { cwd, root, git, driver, workflow, change } = yield* unmergedWorkRepo;
      const { commitSha: previousHead } = yield* driver.resolveCommit({ cwd, revision: "HEAD" });
      yield* git(cwd, ["branch", "task"]);
      yield* change("new-base");
      const error = yield* workflow
        .createWorktree(
          { cwd, path: root + "/resumed", refName: "task" },
          { releasedBranch: { previousHead, baseRef: "main", durableRefs: ["refs/heads/main"] } },
        )
        .pipe(Effect.flip);
      assert.equal(error.reason, "disk_full");
      assert.equal(
        (yield* driver.resolveCommit({ cwd, revision: "refs/heads/task" })).commitSha,
        previousHead,
      );
    }).pipe(
      Effect.provide(layerUnmergedWork()),
      Effect.provideService(WorkspaceStatFs, async (target) => ({
        blocks: 2 ** 22,
        bsize: 1024,
        bavail: target.endsWith("resumed") && ++reads > 1 ? 0 : 2 ** 21,
      })),
      Effect.scoped,
    );
  });

  it.effect(
    "finishes a released branch configuration after an interruption without replacing a live base",
    () =>
      Effect.gen(function* () {
        const { cwd, root, git, driver, workflow } = yield* unmergedWorkRepo;
        const { commitSha: start } = yield* driver.resolveCommit({ cwd, revision: "HEAD" });
        const name = "release/1.2";
        const ref = "refs/remotes/upstream/" + name;
        const receiptHash = "a".repeat(64);
        const recordedBase = { name, ref, receiptHash };
        // Git created the ref and the first setting before the interrupted restore stopped.
        yield* git(cwd, [
          "update-ref",
          "--create-reflog",
          "-m",
          "CodeShip restored released branch " + receiptHash,
          "refs/heads/task",
          start,
          "",
        ]);
        yield* git(cwd, ["config", "branch.task.t3-merge-base", name]);
        const restore = () =>
          workflow.createWorktree(
            { cwd, path: root + "/resumed", refName: "task" },
            {
              releasedBranch: {
                previousHead: start,
                baseRef: "main",
                durableRefs: ["refs/heads/main"],
                recordedBase,
              },
            },
          );
        yield* restore();
        assert.equal(yield* driver.readConfigValue(cwd, "branch.task.t3-merge-base-ref"), ref);
        yield* git(cwd, ["worktree", "remove", root + "/resumed"]);
        yield* git(cwd, ["config", "branch.task.t3-merge-base", "other"]);
        yield* git(cwd, ["config", "--unset", "branch.task.t3-merge-base-ref"]);
        yield* restore();
        assert.equal(yield* driver.readConfigValue(cwd, "branch.task.t3-merge-base"), "other");
        assert.isNull(yield* driver.readConfigValue(cwd, "branch.task.t3-merge-base-ref"));
      }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );
  it.effect(
    "restores released branches at a fresh base, retries interrupted restores consistently, and keeps moved or unpreserved tips",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { cwd, root, git, change, driver, workflow } = yield* unmergedWorkRepo;
        const head = (dir: string, revision = "HEAD") =>
          driver
            .resolveCommit({ cwd: dir, revision })
            .pipe(Effect.map((commit) => commit.commitSha));
        const initial = yield* head(cwd);
        yield* git(cwd, ["switch", "-c", "task"]);
        yield* change("delivered");
        const delivered = yield* head(cwd);
        yield* git(cwd, ["update-ref", "refs/archive/delivered", delivered]);
        yield* git(cwd, ["switch", "main"]);
        yield* change("new-main");
        const main = yield* head(cwd);
        const checkout = `${root}/resumed`;
        const restore = (
          previousHead: string,
          create = false,
          recordedBase?: GitWorkflowService.ReleasedBranch["recordedBase"],
        ) =>
          workflow.createWorktree(
            {
              cwd,
              path: checkout,
              refName: create ? "main" : "task",
              ...(create ? { newRefName: "task" } : {}),
            },
            {
              releasedBranch: {
                previousHead,
                baseRef: "main",
                durableRefs: ["refs/heads/main", "refs/archive/delivered"],
                ...(recordedBase ? { recordedBase } : {}),
              },
            },
          );

        yield* restore(delivered);
        assert.equal(yield* head(checkout), main);
        yield* git(cwd, ["worktree", "remove", checkout]);
        yield* git(cwd, ["branch", "-D", "task"]);
        yield* restore(delivered, true);
        assert.equal(yield* head(checkout), main);
        yield* git(cwd, ["worktree", "remove", checkout]);
        yield* git(cwd, ["branch", "-D", "task"]);

        // An interrupted deleted-branch restore creates the ref at base and lands on base on retry.
        const recordedBase = {
          name: "release/1.2",
          ref: "refs/remotes/upstream/release/1.2",
          receiptHash: "b".repeat(64),
        };
        yield* fs.writeFileString(checkout, "interrupted");
        yield* Effect.flip(restore(delivered, true, recordedBase));
        yield* fs.remove(checkout);
        yield* git(cwd, ["config", "--unset", "branch.task.t3-merge-base-ref"]);
        yield* restore(delivered, false, recordedBase);
        assert.equal(yield* head(checkout), main);
        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.task.t3-merge-base"),
          "release/1.2",
        );
        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.task.t3-merge-base-ref"),
          "refs/remotes/upstream/release/1.2",
        );
        yield* git(cwd, ["worktree", "remove", checkout]);

        yield* git(cwd, ["branch", "-f", "task", initial]);
        yield* restore(delivered);
        assert.equal(yield* head(checkout), initial);
        yield* git(cwd, ["worktree", "remove", checkout]);
        yield* restore(initial);
        assert.equal(yield* head(checkout), main);
        yield* git(cwd, ["worktree", "remove", checkout]);
        yield* git(cwd, ["branch", "-D", "task"]);
        yield* restore(initial, true);
        assert.equal(yield* head(checkout), main);
        yield* git(cwd, ["worktree", "remove", checkout]);
        yield* git(cwd, ["branch", "-D", "task"]);

        yield* git(cwd, ["update-ref", "-d", "refs/archive/delivered"]);
        yield* git(cwd, ["update-ref", "refs/archive/delivered/other", delivered]);
        const error = yield* Effect.flip(restore(delivered, true));
        assert.include(error.detail, "durable ref");
        assert.isFalse(yield* workflow.hasCommit({ cwd, refName: "refs/heads/task" }));

        // Existing branch refuses when info/grafts is present so ancestry cannot be forged.
        yield* git(cwd, ["branch", "task", delivered]);
        const graftsPath = (yield* git(cwd, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/grafts",
        ])).stdout.trim();
        yield* fs.writeFileString(graftsPath, `${delivered} ${main}\n`);
        const graftsError = yield* Effect.flip(restore(delivered));
        assert.include(graftsError.detail, "free of grafts");
        yield* fs.remove(graftsPath);
      }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(layerActiveTurns()),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );

  const layerWithRegistry = <E, R>(
    registry: Layer.Layer<VcsDriverRegistry.VcsDriverRegistry, E, R>,
    activeTurns: () => ActiveTurnWorkspaces = () => [],
  ) =>
    GitWorkflowService.layer.pipe(
      Layer.provide(registry),
      Layer.provide(Layer.mock(GitManager.GitManager)({})),
      Layer.provide(layerActiveTurns(activeTurns)),
      Layer.provideMerge(GitVcsDriver.layer),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-resolve-failure-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

  it.effect("keeps why the VCS driver could not be resolved in the Git command error", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* Effect.flip(workflow.hasRefNamed({ cwd: "/repo", refName: "main" }));
      assert.instanceOf(error, GitCommandError);
      assert.include(error.detail, "Failed to resolve the VCS driver for this Git command.");
      assert.include(error.detail, "5000ms");
      assert.strictEqual(error.message, "Git timed out, so please try again.");
    }).pipe(
      Effect.provide(
        layerWithRegistry(
          Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
            resolve: () =>
              Effect.fail(
                new VcsProcessTimeoutError({
                  operation: "GitVcsDriver.detectRepository",
                  command: "git",
                  cwd: "/repo",
                  timeoutMs: 5000,
                }),
              ),
          }),
        ),
      ),
    ),
  );

  const detectionContext = {
    operation: "GitVcsDriver.detectRepository",
    command: "git",
    cwd: "/repo",
  };
  const spawnError = (code: string) =>
    new VcsProcessSpawnError({
      ...detectionContext,
      cause: PlatformError.systemError({
        _tag: code === "ENOENT" ? "NotFound" : "Unknown",
        module: "ChildProcess",
        method: "spawn",
        pathOrDescriptor: "git",
        cause: Object.assign(new Error(`spawn git ${code}`), { code }),
      }),
    });
  // What the check of the working folder before a start reports.
  const missingPathError = (pathOrDescriptor: string) =>
    new VcsProcessSpawnError({
      ...detectionContext,
      cause: PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method: "access",
        pathOrDescriptor,
      }),
    });
  const readFailure = new Error("read EIO");

  it.effect.each([
    { name: "no processes left", cause: spawnError("EAGAIN"), reason: "host_exhausted" },
    { name: "a start the system refused", cause: spawnError("EACCES"), reason: "no_answer" },
    {
      name: "a timeout",
      cause: new VcsProcessTimeoutError({ ...detectionContext, timeoutMs: 5_000 }),
      reason: "timed_out",
    },
    {
      name: "unreadable output",
      cause: new VcsProcessOutputReadError({
        ...detectionContext,
        stream: "stdout",
        cause: readFailure,
      }),
      reason: "no_answer",
    },
    {
      name: "input Git never took",
      cause: new VcsProcessStdinWriteError({
        ...detectionContext,
        stdinBytes: 1,
        cause: readFailure,
      }),
      reason: "no_answer",
    },
    {
      name: "a killed Git",
      cause: new VcsProcessMissingExitCodeError(detectionContext),
      reason: "no_answer",
    },
    {
      name: "something else missing",
      cause: missingPathError("/repo/.git/hooks"),
      reason: "no_answer",
    },
    // These say something about the folder, so they are answers.
    { name: "a missing folder", cause: missingPathError("/repo"), reason: undefined },
    { name: "a missing Git", cause: spawnError("ENOENT"), reason: undefined },
    {
      name: "a Git error",
      cause: new VcsProcessExitError({ ...detectionContext, exitCode: 128, detail: "" }),
      reason: undefined,
    },
  ])("says whether looking for a repository got an answer: $name", ({ cause, reason }) =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const cwd = "/repo";
      const commandErrors = [
        yield* Effect.flip(workflow.hasRefNamed({ cwd, refName: "main" })),
        yield* Effect.flip(workflow.listRefs({ cwd })),
      ];
      for (const error of commandErrors) {
        assert.instanceOf(error, GitCommandError);
        assert.strictEqual("reason" in error ? error.reason : undefined, reason);
      }
      const workflowErrors = [
        yield* Effect.flip(workflow.status({ cwd })),
        yield* Effect.flip(workflow.localStatus({ cwd })),
        yield* Effect.flip(workflow.currentBranch(cwd)),
        yield* Effect.flip(workflow.unmergedWork({ cwd })),
        yield* Effect.flip(workflow.remoteStatus({ cwd })),
        yield* Effect.flip(workflow.repositoryRoot(cwd)),
        yield* Effect.flip(workflow.renameBranch({ cwd, oldBranch: "a", newBranch: "b" })),
      ];
      for (const error of workflowErrors) {
        if (reason === undefined) {
          assert.instanceOf(error, GitManagerError);
        } else {
          assert.instanceOf(error, GitCommandError);
          assert.propertyVal(error, "reason", reason);
        }
        assert.strictEqual(error.cause, cause);
      }
    }).pipe(
      Effect.provide(
        layerWithRegistry(
          Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
            resolve: () => Effect.fail(cause),
            detect: () => Effect.fail(cause),
          }),
        ),
      ),
    ),
  );

  it.effect("says that Git never answered while it looked for a turn in the checkout", () => {
    let root = "";
    const cause = spawnError("EAGAIN");
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-turn-guard-" }),
      );
      yield* fileSystem.makeDirectory(`${root}/nested`);
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* Effect.flip(workflow.switchRef({ cwd: root, refName: "other" }));
      assert.instanceOf(error, GitCommandError);
      assert.include(error, {
        reason: "host_exhausted",
        detail: "Failed to check for turns running in this checkout.",
        cause,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerWithRegistry(
          Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
            resolve: () =>
              Effect.sync(
                () =>
                  ({
                    kind: "git",
                    repository: { rootPath: root },
                  }) as VcsDriverRegistry.VcsDriverHandle,
              ),
            detect: () => Effect.fail(cause),
          }),
          () => [
            {
              threadId: ThreadId.make("thread:nested"),
              projectId: ProjectId.make("project:nested"),
              worktreePath: `${root}/nested`,
            },
          ],
        ),
      ),
    );
  });

  it.effect("says why Git could not read a folder the registry finds no repository in", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const broken = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-broken-config-" });
      yield* fileSystem.makeDirectory(`${broken}/.git/objects`, { recursive: true });
      yield* fileSystem.makeDirectory(`${broken}/.git/refs`);
      yield* fileSystem.writeFileString(`${broken}/.git/HEAD`, "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(`${broken}/.git/config`, "[core\n");
      const brokenError = yield* Effect.flip(
        workflow.hasRefNamed({ cwd: broken, refName: "main" }),
      );
      assert.include(brokenError.message, "fatal: bad config line … in file …");

      const plain = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-no-repo-" });
      const plainError = yield* Effect.flip(workflow.hasRefNamed({ cwd: plain, refName: "main" }));
      assert.include(plainError.message, "No supported VCS repository was detected");
    }).pipe(Effect.provide(layerWithRegistry(VcsDriverRegistry.layer)), Effect.scoped),
  );

  it.effect("counts uncommitted files and commits the default branch lacks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { cwd, git, change, workflow } = yield* unmergedWorkRepo;
      assert.deepEqual(yield* workflow.unmergedWork({ cwd }), {
        refName: "main",
        changedFileCount: 0,
        unmergedCommitCount: 0,
      });

      yield* git(cwd, ["switch", "-c", "t3/feature"]);
      yield* change("one");
      yield* change("two");
      yield* fileSystem.writeFileString(`${cwd}/notes.txt`, "draft");
      assert.deepEqual(yield* workflow.unmergedWork({ cwd }), {
        refName: "t3/feature",
        changedFileCount: 1,
        unmergedCommitCount: 2,
      });
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect("counts each change that config hides from status", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { cwd, git, workflow } = yield* unmergedWorkRepo;
      const commit = ["-c", "user.email=t@t", "-c", "user.name=t", "commit"];
      // An existing repository at the path is added as is, without a clone.
      yield* fileSystem.makeDirectory(`${cwd}/vendored`);
      yield* git(`${cwd}/vendored`, ["init", "-b", "main"]);
      yield* git(`${cwd}/vendored`, [...commit, "--allow-empty", "-m", "init"]);
      yield* git(cwd, ["submodule", "add", "./vendored", "vendored"]);
      yield* git(cwd, [...commit, "-m", "vendored"]);
      yield* git(cwd, ["config", "submodule.vendored.ignore", "all"]);
      yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
      yield* fileSystem.writeFileString(`${cwd}/vendored/draft.txt`, "draft");
      yield* fileSystem.makeDirectory(`${cwd}/drafts`);
      yield* fileSystem.writeFileString(`${cwd}/drafts/one.txt`, "draft");
      yield* fileSystem.writeFileString(`${cwd}/drafts/two.txt`, "draft");
      assert.equal((yield* workflow.unmergedWork({ cwd })).changedFileCount, 3);
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect("clears the commits of a merged pull request only up to its head", () => {
    let pullRequest: GitManager.GitBranchPullRequest | null = null;
    return Effect.gen(function* () {
      const { root, cwd, git, change, driver, workflow } = yield* unmergedWorkRepo;
      const origin = `${root}/origin.git`;
      yield* git(cwd, ["init", "--bare", "-b", "main", origin]);
      yield* git(cwd, ["remote", "add", "origin", origin]);
      yield* git(cwd, ["push", "origin", "main"]);
      yield* git(cwd, ["switch", "-c", "t3/feature"]);
      // T3 records the branch a worktree's branch was cut from.
      yield* git(cwd, ["config", "branch.t3/feature.t3-merge-base", "main"]);
      yield* change("one");
      const head = yield* driver.resolveCommit({ cwd, revision: "HEAD" });
      const merged: GitManager.GitBranchPullRequest = {
        number: 1,
        title: "Feature",
        url: "https://github.com/t3/t3/pull/1",
        baseRef: "main",
        headRef: "t3/feature",
        state: "merged",
        repositoryKey: "github.com/t3/t3",
        updatedAt: null,
        headSha: head.commitSha,
      };
      pullRequest = merged;
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 0);
      const admission = {
        cwd,
        remoteDefault: { mergedPullRequestRepositoryKey: "github.com/t3/t3" },
      };
      assert.equal((yield* workflow.unmergedWork(admission)).unmergedCommitCount, 0);
      pullRequest = { ...merged, repositoryKey: "github.com/other/t3" };
      assert.equal((yield* workflow.unmergedWork(admission)).unmergedCommitCount, 1);
      // A merge into another branch leaves the commits outside the branch's base.
      pullRequest = { ...merged, baseRef: "staging" };
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 1);
      pullRequest = merged;
      yield* change("after-merge");
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 2);
      assert.equal((yield* workflow.unmergedWork(admission)).unmergedCommitCount, 2);
      // Without the merged head, the merge cannot vouch for the commits checked out.
      pullRequest = { ...merged, headSha: null };
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 2);
    }).pipe(Effect.provide(layerUnmergedWork(() => pullRequest)), Effect.scoped);
  });

  it.effect("fetches the default branch before counting work shipped from another checkout", () =>
    Effect.gen(function* () {
      const { root, cwd, git, change, workflow } = yield* unmergedWorkRepo;
      const origin = `${root}/origin.git`;
      for (const args of [
        ["init", "--bare", "-b", "main", origin],
        ["remote", "add", "origin", origin],
        ["push", "origin", "main"],
        ["switch", "-c", "t3/feature"],
      ]) {
        yield* git(cwd, args);
      }
      yield* change("one");
      yield* git(cwd, ["push", "origin", "HEAD:main"]);
      // The local default ref lags behind the remote until the check fetches it.
      yield* git(cwd, ["update-ref", "refs/remotes/origin/main", "refs/heads/main"]);
      assert.equal(
        (yield* workflow.unmergedWork({ cwd, remoteDefault: {} })).unmergedCommitCount,
        1,
      );
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 0);
      assert.equal(
        (yield* workflow.unmergedWork({ cwd, remoteDefault: {} })).unmergedCommitCount,
        0,
      );
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect.each([
    ["landed, then overlapped", null],
    ["reformatted, then overlapped", RepoWorktreeCapacity.UNMERGED],
    ["landed and overlapped, with an unlanded commit", RepoWorktreeCapacity.UNMERGED],
    ["landed, then reverted", RepoWorktreeCapacity.UNMERGED],
  ] as const)("a rebased landing that main %s gives the slot reason %s", ([state, reason]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, cwd, git, change, workflow } = yield* unmergedWorkRepo;
      const identity = ["-c", "user.email=t@t", "-c", "user.name=t"];
      const write = (contents: string) =>
        fileSystem
          .writeFileString(`${cwd}/code.py`, contents)
          .pipe(
            Effect.andThen(git(cwd, ["add", "code.py"])),
            Effect.andThen(git(cwd, [...identity, "commit", "-m", "code"])),
          );
      yield* write("return 1\n");
      yield* git(cwd, ["switch", "-c", "t3/feature"]);
      yield* write("  return 2\n");
      yield* git(cwd, ["switch", "main"]);
      yield* change("other");
      if (state.startsWith("reformatted")) yield* write("return 2\n");
      else yield* git(cwd, [...identity, "cherry-pick", "t3/feature"]);
      if (state === "landed, then reverted")
        yield* git(cwd, [...identity, "revert", "--no-edit", "HEAD"]);
      else yield* write("return 3\n");
      const origin = `${root}/origin.git`;
      yield* git(cwd, ["init", "--bare", "-b", "main", origin]);
      yield* git(cwd, ["remote", "add", "origin", origin]);
      yield* git(cwd, ["push", "origin", "main"]);
      yield* git(cwd, ["switch", "t3/feature"]);
      if (state.endsWith("unlanded commit")) yield* change("unlanded");
      const capacity = yield* RepoWorktreeCapacity.RepoWorktreeCapacity;

      const slot = yield* capacity.read({
        threadId: ThreadId.make("landed"),
        cwd,
        revision: "1",
      });
      const refusals = settleRefusals({
        codeOutcome: false,
        unmergedWork: yield* workflow.unmergedWork({ cwd }),
        receipts: [],
      });

      assert.deepEqual(
        { slot, refused: refusals.length > 0 },
        { slot: reason, refused: reason !== null },
      );
    }).pipe(
      Effect.provide(RepoWorktreeCapacity.layer.pipe(Layer.provideMerge(layerUnmergedWork()))),
      Effect.scoped,
    ),
  );

  it.effect("reads a checkout with changed files for a slot check without a remote", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { cwd, git, change, workflow } = yield* unmergedWorkRepo;
      yield* git(cwd, ["switch", "-c", "t3/feature"]);
      yield* change("one");
      yield* fileSystem.writeFileString(`${cwd}/notes.txt`, "draft");

      const work = yield* workflow.unmergedWork({ cwd, remoteDefault: {} });

      assert.deepInclude(work, { refName: "t3/feature", changedFileCount: 1 });
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect("counts a commit the remote default branch no longer holds after it was rewound", () =>
    Effect.gen(function* () {
      const { root, cwd, git, change, workflow } = yield* unmergedWorkRepo;
      const origin = `${root}/origin.git`;
      for (const args of [
        ["init", "--bare", "-b", "main", origin],
        ["remote", "add", "origin", origin],
        ["push", "origin", "main"],
        ["switch", "-c", "t3/feature"],
      ]) {
        yield* git(cwd, args);
      }
      yield* change("one");
      yield* git(cwd, ["push", "origin", "HEAD:main"]);
      yield* git(cwd, ["fetch", "origin"]);
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 0);
      // The remote drops the commit; the local remote-tracking ref still holds it.
      yield* git(cwd, ["push", "--force", "origin", "HEAD~1:refs/heads/main"]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 1);
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect("finds no work in a missing folder but fails on a .git Git rejects", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, cwd, git, change, workflow } = yield* unmergedWorkRepo;
      assert.deepEqual(yield* workflow.unmergedWork({ cwd: `${root}/missing` }), {
        refName: null,
        changedFileCount: 0,
        unmergedCommitCount: 0,
      });
      // Git rejects this .git as it does a pruned worktree's, yet the folder may hold work.
      yield* fileSystem.makeDirectory(`${root}/pruned`);
      yield* fileSystem.writeFileString(`${root}/pruned/.git`, `gitdir: ${root}/gone\n`);
      const pruned = yield* Effect.flip(workflow.unmergedWork({ cwd: `${root}/pruned` }));
      assert.include(pruned.message, "does not recognize");

      // The repository stays detected after its HEAD breaks, so status is what finds it rejected.
      yield* git(cwd, ["switch", "-c", "t3/feature"]);
      yield* change("one");
      assert.equal((yield* workflow.unmergedWork({ cwd })).unmergedCommitCount, 1);
      yield* fileSystem.writeFileString(`${cwd}/.git/HEAD`, "not a ref\n");
      const damaged = yield* Effect.flip(workflow.unmergedWork({ cwd }));
      assert.include(damaged.message, "does not recognize");
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect("fails instead of counting zero when Git cannot count the commits", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, cwd, git, change, workflow } = yield* unmergedWorkRepo;
      yield* git(cwd, ["switch", "-c", "t3/feature"]);
      yield* change("unpushed");
      // The default branch's ref names a commit Git stores but cannot parse, so counting fails.
      yield* fileSystem.writeFileString(`${root}/bogus`, "not a commit\n");
      const bogus = yield* git(cwd, [
        "hash-object",
        "-t",
        "commit",
        "--literally",
        "-w",
        `${root}/bogus`,
      ]);
      yield* git(cwd, ["remote", "add", "origin", `${root}/nowhere`]);
      yield* fileSystem.makeDirectory(`${cwd}/.git/refs/remotes/origin`, { recursive: true });
      yield* fileSystem.writeFileString(`${cwd}/.git/refs/remotes/origin/main`, bogus.stdout);
      const failure = yield* Effect.flip(workflow.unmergedWork({ cwd }));
      assert.include(failure.message, "GitVcsDriver.countUnmergedCommits.rangeCount");
    }).pipe(Effect.provide(layerUnmergedWork()), Effect.scoped),
  );

  it.effect(
    "moves a released branch to the base only while a durable ref still holds its head",
    () => {
      const created: string[] = [];
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-released-" });
        const cwd = `${root}/repo`;
        yield* fileSystem.makeDirectory(cwd);
        const git = (...args: ReadonlyArray<string>) =>
          driver
            .execute({ operation: "test.setupRepo", cwd, args: [...args] })
            .pipe(Effect.map((result) => result.stdout.trim()));
        const commit = (name: string) =>
          Effect.gen(function* () {
            yield* fileSystem.writeFileString(`${cwd}/${name}.txt`, name);
            yield* git("add", `${name}.txt`);
            yield* git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", name);
            return yield* git("rev-parse", "HEAD");
          });
        const tip = (branch: string) => git("rev-parse", `refs/heads/${branch}`);
        yield* git("init", "-b", "main");
        yield* commit("init");
        const branchWith = (branch: string, file: string) =>
          git("switch", "-c", branch, "main").pipe(
            Effect.andThen(commit(file)),
            Effect.tap(() => git("switch", "main")),
          );
        const rebased = yield* branchWith("rebased", "landed");
        const unlanded = yield* branchWith("archived", "unlanded");
        const forgotten = yield* branchWith("forgotten", "lost");
        const busy = yield* branchWith("busy", "busy");
        const moved = yield* branchWith("moved", "moved");
        yield* git("update-ref", "refs/remotes/origin/rebased", rebased);
        yield* git("update-ref", "refs/archive/archived", unlanded);
        yield* git("update-ref", "refs/archive/busy", busy);
        yield* git("-c", "user.email=t@t", "-c", "user.name=t", "cherry-pick", rebased);
        yield* fileSystem.writeFileString(`${cwd}/busy.txt`, "conflict");
        yield* git("add", "busy.txt");
        yield* git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "conflict");
        const base = yield* git("rev-parse", "main");
        yield* git("switch", "moved");
        const movedTip = yield* commit("after-release");
        yield* git("switch", "main");
        yield* git("worktree", "add", `${root}/busy`, "busy");
        // A rebase stopped on a conflict detaches HEAD but still holds the branch.
        yield* driver.execute({
          operation: "test.setupRepo",
          cwd: `${root}/busy`,
          args: ["-c", "user.email=t@t", "-c", "user.name=t", "rebase", "main"],
          allowNonZeroExit: true,
        });

        const recreate = (branch: string, previousHead: string, durableRefs: string[]) =>
          workflow.createWorktree(
            { cwd, refName: branch, path: `${root}/${branch}-new` },
            { releasedBranch: { previousHead, baseRef: "refs/heads/main", durableRefs } },
          );
        yield* recreate("rebased", rebased, ["refs/remotes/origin/rebased"]);
        yield* recreate("archived", unlanded, ["refs/heads/main", "refs/archive/archived"]);
        yield* recreate("forgotten", forgotten, ["refs/heads/main", "refs/archive/deleted"]);
        yield* recreate("moved", moved, ["refs/heads/main"]);
        const refused = yield* Effect.flip(recreate("busy", busy, ["refs/archive/busy"]));

        assert.deepEqual(
          {
            rebased: yield* tip("rebased"),
            archived: yield* tip("archived"),
            forgotten: yield* tip("forgotten"),
            moved: yield* tip("moved"),
            busy: yield* tip("busy"),
          },
          { rebased: base, archived: base, forgotten, moved: movedTip, busy },
        );
        assert.deepEqual(created, ["rebased", "archived", "forgotten", "moved"]);
        assert.include(refused.message, "another worktree");
        assert.propertyVal(refused, "reason", "branch_checked_out_in_worktree");
      }).pipe(
        Effect.provide(
          GitWorkflowService.layer.pipe(
            Layer.provide(layerActiveTurns()),
            Layer.provide(VcsDriverRegistry.layer),
            Layer.provide(
              Layer.mock(GitManager.GitManager)({
                createWorktree: (input, options) =>
                  Effect.gen(function* () {
                    if (options?.prepareBranch) yield* options.prepareBranch;
                    created.push(input.refName);
                    return { worktree: { path: input.path ?? "", refName: input.refName } };
                  }),
              }),
            ),
            Layer.provideMerge(GitVcsDriver.layer),
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-released-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
        Effect.scoped,
      );
    },
  );

  it.effect("refuses to move a checkout while a turn is running in it", () => {
    let active: ActiveTurnWorkspaces = [];
    let projectRoot = "";
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // Resolved, or macOS's /var link puts the missing worktree outside the resolved checkout.
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-turn-guard-" }),
      );
      const cwd = `${root}/repo`;
      const nested = `${cwd}/src`;
      const side = `${cwd}/.worktrees/side`;
      projectRoot = cwd;
      yield* fileSystem.makeDirectory(nested, { recursive: true });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["branch", "other"],
        ["worktree", "add", "-b", "side", side],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const projectId = ProjectId.make("project:turn-guard");
      const projectTurn = {
        threadId: ThreadId.make("thread:project"),
        projectId,
        worktreePath: null,
      };
      const sideTurn = { threadId: ThreadId.make("thread:side"), projectId, worktreePath: side };

      const goneTurn = {
        threadId: ThreadId.make("thread:gone"),
        projectId,
        worktreePath: `${cwd}/.worktrees/gone`,
      };

      // A worktree inside the checkout's folder is a checkout of its own.
      active = [sideTurn, goneTurn];
      assert.deepEqual(yield* workflow.switchRef({ cwd, refName: "other" }), { refName: "other" });
      const sideBusy = yield* Effect.flip(workflow.switchRef({ cwd: side, refName: "main" }));
      assert.instanceOf(sideBusy, VcsCheckoutBusyError);
      assert.equal(sideBusy.threadId, sideTurn.threadId);

      active = [projectTurn];
      for (const refused of [
        workflow.switchRef({ cwd: nested, refName: "main" }),
        workflow.createRef({ cwd: nested, refName: "feature", switchRef: true }),
      ]) {
        const busy = yield* Effect.flip(refused);
        assert.instanceOf(busy, VcsCheckoutBusyError);
        assert.equal(busy.threadId, projectTurn.threadId);
      }
      assert.equal(yield* workflow.currentBranch(cwd), "other");
      assert.deepEqual(yield* workflow.createRef({ cwd, refName: "feature" }), {
        refName: "feature",
      });

      // A park observing the checkout sees a command that moves it.
      active = [];
      const park = yield* observeWorkspaceStarts(cwd, { operation: "park" });
      yield* workflow.switchRef({ cwd, refName: "main" });
      assert.equal(yield* park, "a workspace process started during inspection");
      // So does a publish.
      const publishing = yield* observeWorkspaceStarts(cwd, { operation: "park" });
      yield* workflow
        .runStackedAction({ actionId: "publish", cwd, action: "commit_push" })
        .pipe(Effect.exit);
      assert.equal(yield* publishing, "a workspace process started during inspection");
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            layerActiveTurns(
              () => active,
              () => projectRoot,
            ),
          ),
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provide(
            Layer.mock(GitManager.GitManager)({
              runStackedAction: () => Effect.die("not published in this test"),
            }),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-turn-guard-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.scoped,
    );
  });

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            ),
          ),
        ),
      ),
      Effect.scoped,
    ),
  );
});
