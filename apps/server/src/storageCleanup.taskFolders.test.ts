// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { withWorkspaceProcessStart } from "./workspace/workspaceLease.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { DeletionFiles, prepareUnattendedRemoval } from "./vcs/worktreeDeletion.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  addUndeletableMetadata,
  cleanupFixture,
  runCleanupTest,
  savedWorkFixture,
  shell,
} from "./storageCleanup.testkit.ts";

describe("a removal that the death of the server cut", () => {
  const LEFTOVERS = "Holds files that changed during the removal or could not be deleted";
  const decodeRemovalRecord = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({ moves: Schema.Array(Schema.Struct({ to: Schema.String })) }),
    ),
  );
  const recordsOf = ({ stateDir }: { readonly stateDir: string }) =>
    NodePath.join(stateDir, "worktree-removals");

  /** Stops a removal for good at one step. Returns the folders that its record names. */
  const dieDuringRemoval = Effect.fn("test.dieDuringRemoval")(function* (
    { config, fs }: Effect.Success<ReturnType<typeof cleanupFixture>>,
    checkout: string,
    step: "first move" | "last move" | "first deleted file",
  ) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const reached = Promise.withResolvers<void>();
    const dead = new Promise<never>(() => {});
    const lastRename = { "first move": 1, "last move": 2, "first deleted file": null }[step];
    let renames = 0;
    let deleting = false;
    const files = {
      rename: async (...[from, to]: Parameters<typeof NodeFSP.rename>) => {
        await NodeFSP.rename(from, to);
        if (++renames !== lastRename) return;
        reached.resolve();
        await dead;
      },
      unlink: async (file: Parameters<typeof NodeFSP.unlink>[0]) => {
        if (deleting) return dead;
        deleting = true;
        await NodeFSP.unlink(file);
        reached.resolve();
        return dead;
      },
    };
    yield* Effect.gen(function* () {
      const { remove } = yield* prepareUnattendedRemoval({
        operation: "cleanup-test.remove",
        worktreePath: checkout,
        records: recordsOf(config),
        execute: git.execute,
        awaitIndexRefresh: git.awaitWorktreeIndexRefresh,
      });
      yield* Effect.forkDetach(remove);
    }).pipe(Effect.provideService(DeletionFiles, files));
    yield* Effect.promise(() => reached.promise);
    const [record] = yield* fs.readDirectory(recordsOf(config));
    const { moves } = yield* decodeRemovalRecord(
      yield* fs.readFileString(NodePath.join(recordsOf(config), record!)),
    );
    return moves.map(({ to }) => to);
  });

  it.live("is undone when the server starts, and a sweep removes the checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree, command } = fixture;
        yield* dieDuringRemoval(fixture, worktree, "first move");
        expect((yield* Effect.result(command(worktree, ["status"])))._tag).toBe("Failure");

        const service = yield* fixture.restart;

        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries).toEqual([
          expect.objectContaining({ path: worktree, outcome: "removed" }),
        ]);
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );

  it.live("keeps an edit that was made before the server started again", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree } = fixture;
        const tracked = NodePath.join(worktree, "tracked.txt");
        yield* dieDuringRemoval(fixture, worktree, "first move");
        yield* fs.writeFileString(tracked, "late edit\n");

        const report = yield* (yield* fixture.restart).runNow;

        expect(report.entries).toEqual([
          expect.objectContaining({
            path: worktree,
            outcome: "kept",
            reason: "Has uncommitted changes (1 file)",
          }),
        ]);
        expect(yield* fs.readFileString(tracked)).toBe("late edit\n");
      }),
    ),
  );

  it.live("is reported in every sweep until somebody removed what it left", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, worktree } = fixture;
        const places = yield* dieDuringRemoval(fixture, worktree, "first deleted file");

        const service = yield* fixture.restart;
        const { entries } = yield* service.runNow;

        expect(entries).toEqual(
          places.map((path) =>
            expect.objectContaining({ path, outcome: "kept", reason: LEFTOVERS }),
          ),
        );
        expect((yield* service.runNow).entries).toEqual(entries);
        for (const place of places) yield* fs.remove(place, { recursive: true });
        expect((yield* service.runNow).entries).toEqual([]);
      }),
    ),
  );

  it.live("leaves a checkout alone that took the place of the old one", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, repo, worktree, command } = fixture;
        const places = yield* dieDuringRemoval(fixture, worktree, "first deleted file");
        yield* command(repo, ["worktree", "add", worktree, "feature"]);
        const tracked = NodePath.join(worktree, "tracked.txt");
        yield* fs.writeFileString(tracked, "new work\n");

        const report = yield* (yield* fixture.restart).runNow;

        expect(report.entries.map(({ path, outcome }) => ({ path, outcome }))).toEqual(
          [...places, worktree].map((path) => ({ path, outcome: "kept" })),
        );
        expect(yield* fs.readFileString(tracked)).toBe("new work\n");
      }),
    ),
  );

  // A Windows release stages its files in another way and has a resume of its own.
  describe.skipIf(isWindowsHost)("of a release", () => {
    const dieDuringRelease = Effect.fn("test.dieDuringRelease")(function* (
      fixture: Effect.Success<ReturnType<typeof savedWorkFixture>>,
      step: Parameters<typeof dieDuringRemoval>[2],
    ) {
      const sql = yield* SqlClient.SqlClient;
      const { worktree, ownershipStore, unload } = fixture;
      yield* unload;
      const row = (yield* ownershipStore.getWorkspace(worktree))!;
      const claim = yield* ownershipStore.claimRelease({
        worktreePath: row.canonicalPath,
        stage: "releasing",
        expectedRequestJson: row.requestJson!,
      });
      expect(claim.claimed).toBe(true);
      const places = yield* dieDuringRemoval(fixture, worktree, step);
      yield* sql`
        UPDATE workspaces SET release_epoch = 'stale-boot-epoch'
        WHERE canonical_path = ${row.canonicalPath}
      `;
      yield* ownershipStore.reconcileStaleReleasing();
      return places;
    });

    it.live("waits while the disk that holds its checkout is away", () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* savedWorkFixture();
          const { fs, worktree, list } = fixture;
          const disk = NodePath.dirname(worktree);
          yield* dieDuringRelease(fixture, "last move");
          yield* fs.rename(disk, `${disk}-away`);
          const service = yield* fixture.restart;

          yield* service.runNow;
          const whileAway = yield* list;
          yield* fs.rename(`${disk}-away`, disk);
          const { entries } = yield* service.runNow;

          expect(whileAway).toMatchObject({
            state: "held",
            hold: expect.stringContaining(
              "A removal was interrupted and it could not be moved back",
            ),
          });
          expect(entries).toEqual([
            expect.objectContaining({ path: worktree, outcome: "removed" }),
          ]);
        }),
      ),
    );

    it.live.each([
      { step: "first move", left: false },
      { step: "last move", left: false },
      { step: "first deleted file", left: true },
    ] as const)("is finished after a cut at its $step", ({ step, left }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* savedWorkFixture();
          const { worktree } = fixture;
          const places = yield* dieDuringRelease(fixture, step);

          const service = yield* fixture.restart;
          const { entries } = yield* service.runNow;

          expect(entries.map(({ path, outcome }) => ({ path, outcome }))).toEqual(
            left
              ? places.map((path) => ({ path, outcome: "kept" }))
              : [{ path: worktree, outcome: "removed" }],
          );
          expect((yield* service.worktreeQueue({})).entries[0]).toMatchObject({ state: "saved" });
        }),
      ),
    );
  });

  it.live("holds the task folder that the checkout belongs to", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
        const { fs, taskFolder } = fixture;
        const { root } = taskFolder;
        fixture.setThreads([shell({ branch: "task", worktreePath: root })]);
        const places = yield* dieDuringRemoval(
          fixture,
          NodePath.join(root, "dist", "api"),
          "first deleted file",
        );

        const { entries } = yield* (yield* fixture.restart).runNow;

        expect(entries.map(({ path, reason }) => ({ path, reason }))).toEqual(
          [...places, root].map((path) => ({ path, reason: LEFTOVERS })),
        );
        expect(yield* fs.exists(NodePath.join(root, "dist", "web", "tracked.txt"))).toBe(true);
      }),
    ),
  );

  it.live("is reported when its record cannot be read, and other checkouts still go", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, worktree } = yield* cleanupFixture();
        const record = NodePath.join(recordsOf(config), "0a1b2c3d.json");
        yield* fs.makeDirectory(recordsOf(config), { recursive: true });
        yield* fs.writeFileString(record, "{");

        const { entries } = yield* service.runNow;

        expect(entries).toEqual([
          expect.objectContaining({
            path: record,
            outcome: "failed",
            reason: expect.stringMatching(/^Could not read the record of a removal: /),
          }),
          expect.objectContaining({ path: worktree, outcome: "removed" }),
        ]);
      }),
    ),
  );
});

const taskFolderFixture = Effect.fnUntraced(function* (
  folders: (repo: string) => ReadonlyArray<{ readonly name: string; readonly path: string }>,
) {
  const fixture = yield* cleanupFixture();
  const { fs, repo, command } = fixture;
  const trackedFolders = folders(repo);
  for (const { path } of trackedFolders) {
    // A folder beside the project is outside the project's own temporary folder.
    yield* Effect.acquireRelease(fs.makeDirectory(path, { recursive: true }), () =>
      fs.remove(path, { recursive: true, force: true }).pipe(Effect.orDie),
    );
    yield* command(path, ["init", "-b", "main"]);
    yield* command(path, ["config", "user.email", "cleanup@example.test"]);
    yield* command(path, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(NodePath.join(path, "tracked.txt"), "original\n");
    yield* command(path, ["add", "."]);
    yield* command(path, ["commit", "-m", "initial"]);
  }
  const context = yield* Layer.build(
    layerTaskFoldersWithGit({ workspaceRoot: repo, trackedFolders, thread: null }).pipe(
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const taskFolders = Context.get(context, TaskFolders.TaskFolders);
  const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
  const { taskFolder } = yield* taskFolders.create({
    plan: plan!,
    branch: "task",
    projectStart: { refName: "main", baseRefName: "main" },
    startFromOrigin: false,
    projectCommands: "permitted",
  });
  fixture.setTaskFolders(taskFolders);
  return { ...fixture, taskFolders, taskFolder };
});

const nestedRepositories =
  (...names: ReadonlyArray<string>) =>
  (repo: string) =>
    names.map((name) => ({ name, path: NodePath.join(repo, "dist", name) }));

it.live("keeps a task folder while a process is starting in a checkout beside its project", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, setThreads, taskFolder } = yield* taskFolderFixture((repo) => [
        { name: "web", path: `${repo}-web` },
      ]);
      const sibling = taskFolder.repositories[0]!.worktreePath;
      expect(sibling.startsWith(`${taskFolder.projectPath}${NodePath.sep}`)).toBe(false);
      setThreads([shell({ branch: "task", worktreePath: taskFolder.projectPath })]);

      yield* withWorkspaceProcessStart(service.runNow, [sibling]);

      expect(yield* fs.exists(sibling)).toBe(true);
      expect(yield* fs.exists(taskFolder.projectPath)).toBe(true);
    }),
  ),
);

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
      const { service, fs, repo, command, taskFolders, taskFolder } = fixture;
      const { root } = taskFolder;
      const api = NodePath.join(root, "dist", "api");
      const web = NodePath.join(root, "dist", "web");
      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(NodePath.join(api, "tracked.txt"), "uncommitted\n");
      fixture.setThreads([shell({ branch: "task", worktreePath: root })]);

      const late = NodePath.join(web, "tracked.txt");
      fixture.writeDuringRemoval(late, () => NodeFSP.writeFile(late, "late edit\n"));
      const stopped = yield* service.runNow;
      expect(stopped.entries.find((entry) => entry.path === web)).toMatchObject({
        outcome: "kept",
        reason: "Files changed during removal (tracked.txt)",
      });
      expect(yield* fs.readFileString(late)).toBe("late edit\n");
      yield* command(web, ["checkout", "--", "tracked.txt"]);

      const report = yield* service.runNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        { path: api, outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { path: web, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(report.entries.find((entry) => entry.path === web)?.bytes).toBeGreaterThan(0);
      expect(yield* fs.readFileString(NodePath.join(api, "tracked.txt"))).toBe("uncommitted\n");
      expect(yield* fs.exists(web)).toBe(false);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      yield* command(api, ["checkout", "--", "tracked.txt"]);
      yield* service.runNow;

      expect(yield* fs.exists(root)).toBe(false);
      expect(yield* fs.readFileString(NodePath.join(repo, "dist", "api", "tracked.txt"))).toBe(
        "original\n",
      );
    }),
  ),
);

it.live("keeps a task folder's checkout that left its branch during the checks", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let leaving: string | undefined;
      const fixture = yield* taskFolderFixture(nestedRepositories("api", "web")).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            git.execute(input).pipe(
              Effect.tap(() => {
                if (input.operation !== "StorageCleanup.localChanges" || input.cwd !== leaving)
                  return Effect.void;
                const cwd = leaving;
                leaving = undefined;
                const run = (args: ReadonlyArray<string>) =>
                  git.execute({ operation: "test.commit", cwd, args });
                return run(["checkout", "--detach"]).pipe(
                  Effect.andThen(run(["commit", "--allow-empty", "-m", "only copy"])),
                );
              }),
            ),
        }),
      );
      const { service, fs, command, taskFolder } = fixture;
      const api = NodePath.join(taskFolder.root, "dist", "api");
      fixture.setThreads([shell({ branch: "task", worktreePath: taskFolder.root })]);
      leaving = api;

      const { entries } = yield* service.runNow;

      expect(leaving).toBeUndefined();
      expect(entries.find(({ path }) => path === api)).toMatchObject({
        outcome: "kept",
        reason: "Repository or branch changed since check",
      });
      expect((yield* command(api, ["log", "-1", "--format=%s"])).stdout.trim()).toBe("only copy");
      expect(yield* fs.exists(NodePath.join(taskFolder.root, "dist", "web"))).toBe(false);
    }),
  ),
);

it.live.skipIf(isWindowsHost)(
  "keeps a task folder's checkout with file metadata that Git does not track",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
        const { service, fs, taskFolder } = fixture;
        const { root } = taskFolder;
        fixture.setThreads([shell({ branch: "task", worktreePath: root })]);
        const tracked = NodePath.join(root, "dist", "api", "tracked.txt");
        if (isDarwinHost) yield* fs.writeFileString(`${tracked}/..namedfork/rsrc`, "owner data");
        else
          NodeChildProcess.execFileSync("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; os.setxattr(sys.argv[1], 'user.codeship', b'owner data')",
            tracked,
          ]);

        const { entries } = yield* service.runNow;

        expect(
          entries.find(({ path }) => path === NodePath.join(root, "dist", "api")),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringMatching(/tracked POSIX metadata/i),
        });
        expect(yield* fs.exists(tracked)).toBe(true);
        expect(yield* fs.exists(NodePath.join(root, "dist", "web"))).toBe(false);
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "reports the git metadata that a task folder's checkout left behind",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* taskFolderFixture(nestedRepositories("api"));
        const { service, fs, taskFolder } = fixture;
        const checkout = NodePath.join(taskFolder.root, "dist", "api");
        fixture.setThreads([shell({ branch: "task", worktreePath: taskFolder.root })]);
        const { leftovers } = yield* addUndeletableMetadata(fixture, checkout);

        const report = yield* service.runNow;

        const [leftover] = yield* leftovers;
        expect(yield* fs.exists(taskFolder.root)).toBe(false);
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            path: leftover,
            outcome: "kept",
            reason: "Holds files that changed during the removal or could not be deleted",
          }),
        );
      }),
    ),
);

it.live("keeps a task folder's checkout with Git data that only it holds", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* taskFolderFixture(nestedRepositories("api", "web"));
      const { service, fs, command, taskFolder } = fixture;
      const api = NodePath.join(taskFolder.root, "dist", "api");
      const admin = (yield* command(api, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const patch = NodePath.join(admin, "lint-staged/1/unstaged.patch");
      yield* fs.makeDirectory(NodePath.dirname(patch), { recursive: true });
      yield* fs.writeFileString(patch, "only copy\n");
      fixture.setThreads([shell({ branch: "task", worktreePath: taskFolder.root })]);

      const { entries } = yield* service.runNow;

      expect(entries.find(({ path }) => path === api)).toMatchObject({
        outcome: "kept",
        reason: "Has Git data that only this checkout holds (lint-staged/1/unstaged.patch)",
      });
      expect(yield* fs.readFileString(patch)).toBe("only copy\n");
      expect(yield* fs.exists(NodePath.join(taskFolder.root, "dist", "web"))).toBe(false);
    }),
  ),
);
