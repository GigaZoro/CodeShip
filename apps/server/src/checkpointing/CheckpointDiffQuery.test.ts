import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import { CheckpointRef, CheckpointScopeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import {
  CheckpointRefUnavailableError,
  CheckpointTurnRangeUnavailableError,
  CheckpointWorkspacePathMissingError,
} from "./Errors.ts";

const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");

function makeProjection(): ProjectionCheckpointContext {
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "root_run", cwd: "/repo" },
    ],
    checkpoints: [
      {
        scopeId: secondScopeId,
        runId: secondRunId,
        ordinalWithinScope: 1,
        appRunOrdinal: 2,
        status: "ready",
        ref: secondRef,
      },
    ],
  };
}

function layerFor(input: {
  readonly projection: Effect.Effect<ProjectionCheckpointContext, OrchestratorProjectionError>;
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  return CheckpointDiffQuery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () => input.projection,
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
          listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
        }),
      ),
    ),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        {
          ...projection.checkpoints[0]!,
          scopeId: firstScopeId,
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        },
        ...projection.checkpoints,
      ],
    }),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(layer));
});

function makeProjectionAfterStoppedRun(stoppedRunCheckpoint: boolean) {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (
    ordinalWithinScope: number,
    runId: RunId | null,
  ): ProjectionCheckpointContext["checkpoints"][number] => ({
    scopeId: firstScopeId,
    runId,
    ordinalWithinScope,
    appRunOrdinal: runId === null ? null : ordinalWithinScope,
    status: "ready",
    ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
  });
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "interrupted" },
      { id: thirdRunId, ordinal: 3, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: thirdRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "tool", cwd: "/repo" },
    ],
    checkpoints: [
      {
        ...checkpoint(2, null),
        scopeId: secondScopeId,
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      },
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  } satisfies ProjectionCheckpointContext;
}

it.effect.each([false, true])(
  "diffs the turn after a stopped run from its parent checkpoint (stopped run captured: %s)",
  (stoppedRunCheckpoint) => {
    const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
      Effect.succeed("diff --git a/file b/file"),
    );
    const layer = layerFor({
      projection: Effect.succeed(makeProjectionAfterStoppedRun(stoppedRunCheckpoint)),
      diffCheckpoints,
    });

    return Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        diffCheckpoints.mock.calls.map(([input]) => ({
          from: input.fromCheckpointRef,
          to: input.toCheckpointRef,
        })),
        [
          { from: "refs/t3/test/ordinal/2", to: "refs/t3/test/ordinal/3" },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/3" },
          {
            from: yield* checkpointRefForScopeOrdinal({
              scopeId: firstScopeId,
              ordinalWithinScope: 0,
            }),
            to: "refs/t3/test/ordinal/3",
          },
        ],
      );
      const stoppedTurnError = yield* query
        .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 })
        .pipe(Effect.flip);
      assert.instanceOf(stoppedTurnError, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: stoppedTurnError.checkpoint, turnCount: stoppedTurnError.turnCount },
        { checkpoint: "to", turnCount: 2 },
      );
    }).pipe(Effect.provide(layer));
  },
);

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerStore = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcess))),
  Layer.provide(NodeServices.layer),
);
const layerTest = Layer.merge(layerStore, layerVcsProcess).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.effect(
  "reads removed worktree diffs from the exact owning repositories without restoring files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const process = yield* VcsProcess.VcsProcess;
      const store = yield* CheckpointStore.CheckpointStore;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-gone-" }),
      );
      const project = path.join(root, "project");
      const sibling = path.join(root, "shared");
      const checkout = path.join(root, "worktrees", "project", "branch");
      const trackedCheckout = path.join(checkout, "shared");
      const git = (cwd: string, ...args: string[]) =>
        process.run({ operation: "CheckpointDiffQuery.test.git", command: "git", cwd, args });
      const capture = Effect.fnUntraced(function* (
        repository: string,
        cwd: string,
        scopeId: CheckpointScopeId,
      ) {
        yield* fs.makeDirectory(repository);
        yield* git(repository, "init");
        yield* git(repository, "config", "user.email", "test@test.com");
        yield* git(repository, "config", "user.name", "Test");
        yield* git(repository, "commit", "--allow-empty", "-m", "initial");
        yield* git(repository, "worktree", "add", "--detach", cwd);
        const before = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 });
        const after = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 });
        yield* store.captureCheckpoint({ cwd, checkpointRef: before });
        yield* fs.writeFileString(path.join(cwd, "change.txt"), path.basename(repository));
        yield* store.captureCheckpoint({
          cwd,
          checkpointRef: after,
          previousCheckpointRef: before,
        });
        return [before, after].map((ref, ordinalWithinScope) => ({
          scopeId,
          ordinalWithinScope,
          ref,
          runId: ordinalWithinScope === 0 ? null : firstRunId,
          appRunOrdinal: ordinalWithinScope === 1 && scopeId === firstScopeId ? 1 : null,
          status: "ready" as const,
        }));
      });
      const main = yield* capture(project, checkout, firstScopeId);
      const tracked = yield* capture(sibling, trackedCheckout, secondScopeId);
      const shell = { ...liveThreadShell(threadId), worktreePath: checkout, branch: "feature" };
      let branch: string | null = shell.branch;
      let trustedSibling = true;
      let managed = true;
      let rootMissing = false;
      const query = yield* CheckpointDiffQuery.make.pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed({ ...shell, branch }),
              getCheckpointContext: () =>
                Effect.succeed({
                  runs: [{ id: firstRunId, ordinal: 1, status: "completed" }],
                  checkpointScopes: [
                    { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd: checkout },
                    {
                      id: secondScopeId,
                      runId: firstRunId,
                      kind: "manual",
                      cwd: trackedCheckout,
                      repositoryPath: sibling,
                    },
                  ],
                  checkpoints: [
                    ...main.map((entry) =>
                      rootMissing ? { ...entry, status: "missing" as const } : entry,
                    ),
                    ...tracked,
                  ],
                }),
            }),
            Layer.mock(ProjectService.ProjectService)({
              workspaceScanDirectory: (cwd) =>
                Effect.succeed(managed && cwd === checkout ? project : cwd),
              getShell: () =>
                Effect.succeedSome({
                  id: shell.projectId,
                  title: "Project",
                  workspaceRoot: project,
                  defaultModelSelection: null,
                  scripts: [],
                  trackedFolders: trustedSibling ? [{ name: "shared", path: sibling }] : [],
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                }),
            }),
          ),
        ),
      );
      const turn = query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
      const expected = yield* turn;
      assert.include(expected.diff, "+project");
      assert.include(expected.repositories?.[0]?.diff ?? "", "+shared");
      yield* git(sibling, "worktree", "remove", "--force", trackedCheckout);
      yield* git(project, "worktree", "remove", "--force", checkout);
      yield* fs.writeFileString(path.join(project, "change.txt"), "unrelated working copy");
      assert.deepEqual(yield* turn, expected);
      assert.deepEqual(yield* query.getFullThreadDiff({ threadId, toTurnCount: 1 }), expected);
      assert.isFalse(yield* fs.exists(checkout));
      assert.strictEqual(
        yield* fs.readFileString(path.join(project, "change.txt")),
        "unrelated working copy",
      );

      branch = null;
      assert.deepEqual(yield* turn, expected);
      managed = false;
      assert.instanceOf(yield* Effect.flip(turn), CheckpointWorkspacePathMissingError);
      // The root is back without its sibling, as a scratch folder's would be.
      yield* git(project, "worktree", "add", "--detach", checkout);
      assert.instanceOf(yield* Effect.flip(turn), CheckpointWorkspacePathMissingError);
      branch = shell.branch;
      assert.deepEqual(yield* turn, expected);
      yield* git(project, "worktree", "remove", "--force", checkout);
      managed = true;

      yield* fs.makeDirectory(checkout);
      assert.isTrue(yield* Effect.isFailure(turn));
      yield* fs.remove(checkout, { recursive: true });
      managed = false;
      assert.instanceOf(yield* Effect.flip(turn), CheckpointWorkspacePathMissingError);
      rootMissing = true;
      assert.instanceOf(yield* Effect.flip(turn), CheckpointWorkspacePathMissingError);
      managed = true;
      assert.deepEqual((yield* turn).repositories, expected.repositories);
      rootMissing = false;
      trustedSibling = false;
      assert.instanceOf(yield* Effect.flip(turn), CheckpointWorkspacePathMissingError);
      trustedSibling = true;
      yield* git(sibling, "update-ref", "-d", tracked[1]!.ref);
      const missingTracked = yield* Effect.flip(turn);
      assert.instanceOf(missingTracked, CheckpointRefUnavailableError);
      assert.strictEqual(missingTracked.checkpoint, "to");
      yield* git(project, "update-ref", "-d", main[0]!.ref);
      const missingBase = yield* Effect.flip(turn);
      assert.instanceOf(missingBase, CheckpointRefUnavailableError);
      assert.strictEqual(missingBase.checkpoint, "from");
      assert.isFalse(yield* fs.exists(checkout));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["project folder", "worktree"] as const)(
  "still shows a chat's own patch after a repository in its %s was deleted",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const process = yield* VcsProcess.VcsProcess;
      const store = yield* CheckpointStore.CheckpointStore;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-nested-" }),
      );
      const project = path.join(root, "project");
      const git = (cwd: string, ...args: string[]) =>
        process.run({ operation: "CheckpointDiffQuery.test.git", command: "git", cwd, args });
      const init = Effect.fnUntraced(function* (directory: string) {
        yield* fs.makeDirectory(directory);
        yield* git(directory, "init");
        yield* git(directory, "config", "user.email", "test@test.com");
        yield* git(directory, "config", "user.name", "Test");
        yield* git(directory, "commit", "--allow-empty", "-m", "initial");
      });
      yield* init(project);
      const cwd = kind === "worktree" ? path.join(root, "worktree") : project;
      if (kind === "worktree") yield* git(project, "worktree", "add", "-b", "feature", cwd);
      const nested = path.join(cwd, "vendor");
      yield* init(nested);
      const capture = Effect.fnUntraced(function* (
        directory: string,
        scopeId: CheckpointScopeId,
        ordinalWithinScope: number,
      ) {
        const ref = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope });
        yield* store.captureCheckpoint({ cwd: directory, checkpointRef: ref });
        return {
          scopeId,
          ordinalWithinScope,
          ref,
          runId: ordinalWithinScope === 0 ? null : firstRunId,
          appRunOrdinal: ordinalWithinScope === 1 && scopeId === firstScopeId ? 1 : null,
          status: "ready" as const,
        };
      });
      const before = [
        yield* capture(cwd, firstScopeId, 0),
        yield* capture(nested, secondScopeId, 0),
      ];
      yield* fs.writeFileString(path.join(cwd, "own.txt"), "own work\n");
      yield* fs.writeFileString(path.join(nested, "inner.txt"), "inner work\n");
      const checkpoints = [
        ...before,
        yield* capture(cwd, firstScopeId, 1),
        yield* capture(nested, secondScopeId, 1),
      ];
      const shell = {
        ...liveThreadShell(threadId),
        worktreePath: kind === "worktree" ? cwd : null,
        branch: kind === "worktree" ? "feature" : null,
      };
      const query = yield* CheckpointDiffQuery.make.pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
              getCheckpointContext: () =>
                Effect.succeed({
                  runs: [{ id: firstRunId, ordinal: 1, status: "completed" }],
                  checkpointScopes: [
                    { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd },
                    {
                      id: secondScopeId,
                      runId: firstRunId,
                      kind: "manual",
                      cwd: nested,
                      repositoryPath: nested,
                    },
                  ],
                  checkpoints,
                }),
            }),
            Layer.mock(ProjectService.ProjectService)({
              workspaceScanDirectory: (directory) => Effect.succeed(directory),
              getShell: () =>
                Effect.succeedSome({
                  id: shell.projectId,
                  title: "Project",
                  workspaceRoot: project,
                  defaultModelSelection: null,
                  scripts: [],
                  trackedFolders: [],
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                }),
            }),
          ),
        ),
      );
      const turn = query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
      const complete = yield* turn;
      assert.include(complete.diff, "+own work");
      assert.include(complete.repositories?.[0]?.diff ?? "", "+inner work");

      yield* fs.remove(nested, { recursive: true });

      const remaining = yield* turn;
      assert.include(remaining.diff, "+own work");
      assert.deepEqual(remaining.repositories ?? [], []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("shares the turn and full-thread diff budget across real Git batches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-aggregate-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const threadId = ThreadId.make("thread:aggregate-runtime");
    const runId = RunId.make("run:aggregate-runtime");
    const scopeId = CheckpointScopeId.make("scope:aggregate-runtime");
    const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/aggregate-after");
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    // The old commit models files imported by a pull after the baseline was captured.
    yield* fs.writeFileString(path.join(cwd, "upstream.ts"), "imported\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    const ownPaths = Array.from({ length: 1_600 }, (_, index) => `src/module-${index}/file.ts`);
    yield* Effect.forEach(
      ownPaths,
      (file) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), `${"x".repeat(12_000)}\n`);
        }),
      { concurrency: 16, discard: true },
    );
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    const patchSizes: number[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () =>
            Effect.succeed({
              runs: [{ id: runId, ordinal: 1, status: "completed" }],
              checkpointScopes: [{ id: scopeId, runId, kind: "root_run", cwd }],
              checkpoints: [
                {
                  scopeId,
                  runId,
                  ordinalWithinScope: 1,
                  appRunOrdinal: 1,
                  status: "ready",
                  ref: toCheckpointRef,
                },
              ],
            }),
        }),
      ),
      Effect.provideService(CheckpointStore.CheckpointStore, {
        ...store,
        diffCheckpoints: (input) =>
          store.diffCheckpoints(input).pipe(
            Effect.tap((patch) =>
              Effect.sync(() => {
                if (input.format !== "numstat") {
                  patchSizes.push(Buffer.byteLength(patch));
                }
              }),
            ),
          ),
      }),
    );
    const turn = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId, toTurnCount: 1 });
    assert.isTrue(fullThread.diff === turn.diff);
    assert.isAtMost(Buffer.byteLength(turn.diff), 10_000_000);
    assert.isTrue(turn.diff.endsWith("\n\n[truncated]"));
    assert.include(turn.diff, "src/module-0/file.ts");
    assert.notInclude(turn.diff, "upstream.ts");
    assert.lengthOf(turnPatchSizes, 2);
    assert.deepEqual(patchSizes, turnPatchSizes);
    assert.isBelow(turnPatchSizes[0]!, 10_000_000);
    assert.strictEqual(
      turnPatchSizes.reduce((sum, size) => sum + size, 0),
      10_000_001,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("truncates a storage-cut UTF-8 character without replacement text", () => {
  const prefix = "x".repeat(9_999_985);
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    diffCheckpoints: (input) =>
      Effect.succeed(
        Buffer.from(`${prefix}😀${"x".repeat(9)}😀tail`)
          .subarray(0, input.maxOutputBytes)
          .toString("utf8"),
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.isAtMost(Buffer.byteLength(result.diff), 10_000_000);
    assert.isTrue(result.diff === `${prefix}\n\n[truncated]`);
    // A thread without tracked repositories keeps the payload it always had.
    assert.notProperty(result, "repositories");
  }).pipe(Effect.provide(layer));
});

it.effect("preserves an exact-fit filtered patch across batches without a marker", () => {
  const ownPaths = Array.from({ length: 1_000 }, (_, index) => `src/module-${index}/file.ts`);
  const patches = ["é".repeat(3_000_000), "x".repeat(4_000_000)];
  let patchReads = 0;
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    authoredPaths: new Set(ownPaths),
    diffCheckpoints: (input) =>
      Effect.sync(() =>
        input.format === "numstat"
          ? [...ownPaths, "upstream.ts"].map((path) => `1\t0\t${path}\0`).join("")
          : patches[patchReads++]!,
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.isTrue(result.diff === patches.join(""));
    assert.strictEqual(patchReads, 2);
  }).pipe(Effect.provide(layer));
});

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const projection = makeProjection();
  const repository = (name: string, cwd: string, ordinals: ReadonlyArray<number>) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: {
        id,
        runId: firstRunId,
        kind: "manual" as const,
        cwd,
        label: name,
        repositoryPath: cwd,
      },
      checkpoints: ordinals.map((ordinalWithinScope) => ({
        scopeId: id,
        runId: ordinalWithinScope === 2 ? secondRunId : null,
        ordinalWithinScope,
        appRunOrdinal: null,
        status: "ready" as const,
        ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
      })),
    };
  };
  const sibling = repository("shared", "/work/shared", [1, 2]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [2]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [3]);
  const diffCheckpoints = vi.fn((input: CheckpointStore.DiffCheckpointsInput) =>
    Effect.succeed(input.format === "numstat" ? "1\t0\tfile.ts\0" : `patch of ${input.cwd}`),
  );
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      checkpointScopes: [
        ...projection.checkpointScopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        ...projection.checkpoints,
        ...sibling.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    }),
    diffCheckpoints,
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.deepEqual(result.repositories, [
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    assert.strictEqual(result.diff, "patch of /work/app");
    assert.deepEqual(
      diffCheckpoints.mock.calls.find(([input]) => input.cwd === "/work/app")?.[0].excludePaths,
      ["packages/ui"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("answers a turn in a folder that is not a repository with an empty patch", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      checkpoints: projection.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    }),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(layer));
});
