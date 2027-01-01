// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { EventId, ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type StorageCleanupReportEntry,
} from "@t3tools/contracts/settings";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory, symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "./config.ts";
import { queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import { WorktreeOwnershipStore } from "./workspace/WorktreeOwnershipStore.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { windowsRemovalStage } from "./vcs/worktreeRemoval.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  DAY_MS,
  NOW_MS,
  addUndeletableMetadata,
  at,
  cleanupFixture,
  overwriteGitFile,
  pausedMeasurementFixture,
  runCleanupTest,
  shell,
  toGitMetadataPath,
  withLockedWindowsFile,
} from "./storageCleanup.testkit.ts";

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  Effect.gen(function* () {
    const isWindows = yield* HostProcess.isWindows;
    const stat = yield* fs.stat(file);
    return Option.getOrElse(
      Option.map(stat.blocks, (blocks) =>
        isWindows && blocks === 0n ? Number(stat.size) : Number(blocks) * 512,
      ),
      () => Number(stat.size),
    );
  });

const underWorktrees = (
  fixture: { readonly config: { readonly worktreesDir: string } },
  relative: string,
) => NodePath.resolve(fixture.config.worktreesDir, relative);

const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  if (isWindowsHost) {
    // Windows resolves ".." before crossing a junction.
    const commonDir = (yield* fixture.command(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).stdout.trim();
    yield* fixture.fs.writeFileString(
      NodePath.join(adminDir.trim(), "commondir"),
      commonDir + "\n",
    );
  }
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* linkDirectory(adminDir.trim(), NodePath.join(worktree, ".git"));
});

const AUTO_MERGE_KINDS = [
  "HEAD tree",
  "different tree",
  "commit",
  "symbolic ref",
  "newline-less tree",
  "symlink",
  "oversized",
  "active merge",
] as const;

const inspectsAutoMerge = (kind: (typeof AUTO_MERGE_KINDS)[number]) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const { fs, repo, worktree, command } = fixture;
      const marker = (yield* command(worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "AUTO_MERGE",
      ])).stdout.trim();
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      const tree = (yield* command(worktree, ["rev-parse", "HEAD^{tree}"])).stdout.trim();
      if (kind === "active merge") {
        yield* fs.writeFileString(NodePath.join(repo, "merge.txt"), "incoming");
        yield* command(repo, ["add", "merge.txt"]);
        yield* command(repo, ["commit", "-m", "Incoming commit"]);
        yield* command(worktree, ["merge", "--no-ff", "--no-commit", "main"]);
      }
      switch (kind) {
        case "newline-less tree":
          yield* fs.writeFileString(marker, tree);
          break;
        case "symbolic ref":
          yield* fs.writeFileString(marker, "ref: refs/heads/main\n");
          break;
        case "symlink": {
          const target = NodePath.join(repo, ".git", "auto-merge-target");
          yield* fs.writeFileString(target, tree + "\n");
          yield* fs.symlink(target, marker);
          break;
        }
        case "oversized":
          yield* fs.writeFileString(marker, tree.padEnd(66, " "));
          break;
        case "different tree": {
          const other = (yield* command(repo, ["rev-parse", "HEAD~1^{tree}"])).stdout.trim();
          expect(other).not.toBe(tree);
          yield* command(worktree, ["update-ref", "AUTO_MERGE", other]);
          break;
        }
        default:
          yield* command(worktree, ["update-ref", "AUTO_MERGE", kind === "commit" ? head : tree]);
      }
      const runId = RunId.make("finished-integration");
      const owner = shell({
        branch: "feature",
        worktreePath: worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: worktree,
        durableRef: "refs/heads/main",
      });
      const result = (yield* fixture.service.runNow).entries[0];
      if (kind === "HEAD tree") {
        expect(result).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
        return;
      }
      expect(result?.outcome).toBe("kept");
      if (kind === "active merge") {
        expect(result?.reason).toMatch(
          /^Worktree metadata MERGE_(HEAD|MODE|MSG) requires its owner$/,
        );
      } else {
        expect(result?.reason).toBe(
          kind === "symlink" && isWindowsHost
            ? "Worktree metadata requires its owner (reparse-point at AUTO_MERGE)"
            : kind === "symlink" || kind === "oversized"
              ? "Worktree metadata requires its owner"
              : "Worktree has an unpreserved auto-merge tree",
        );
      }
      expect(yield* fs.exists(marker)).toBe(true);
      expect(yield* fs.exists(worktree)).toBe(true);
    }),
  );

it.live.each(AUTO_MERGE_KINDS.filter((kind) => kind !== "symlink"))(
  "inspects a worktree with AUTO_MERGE metadata (%s)",
  inspectsAutoMerge,
);

it.live.skipIf(!symlinksSupported)("inspects a worktree with AUTO_MERGE metadata (symlink)", () =>
  inspectsAutoMerge("symlink"),
);

it.live("keeps edits that Git does not show because it reads another folder", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command } = yield* cleanupFixture();
      const tracked = NodePath.join(worktree, "tracked.txt");
      yield* fs.writeFileString(tracked, "uncommitted work\n");
      yield* command(repo, ["config", "extensions.worktreeConfig", "true"]);
      yield* command(worktree, ["config", "--worktree", "core.worktree", repo]);
      expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");

      const { entries } = yield* service.runNow;

      expect(entries).toEqual([
        expect.objectContaining({
          path: worktree,
          outcome: "kept",
          reason: expect.stringMatching(/^Git reads another folder in its place/),
        }),
      ]);
      expect(yield* fs.readFileString(tracked)).toBe("uncommitted work\n");
    }),
  ),
);

it.live.skipIf(isWindowsHost)(
  "keeps the registration of a worktree that a copy of it points at",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const original = NodePath.join(
          yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-original-" })),
          "feature",
        );
        yield* command(repo, ["worktree", "move", worktree, original]);
        yield* fs.copy(original, worktree);
        yield* fs.remove(NodePath.join(worktree, ".git"));
        yield* fs.symlink(NodePath.join(original, ".git"), NodePath.join(worktree, ".git"));

        const { entries } = yield* service.runNow;

        expect(entries).toEqual([
          expect.objectContaining({
            path: worktree,
            outcome: "kept",
            reason: "Git does not list this folder as a worktree",
          }),
        ]);
        expect((yield* command(original, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* command(repo, ["worktree", "list", "--porcelain"])).stdout).toContain(
          `worktree ${original}\n`,
        );
      }),
    ),
);

describe("orphan worktree reports", () => {
  it.live("keeps orphan results visible when thread results fill the report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads(
          Array.from({ length: 205 }, (_, index) =>
            shell({
              id: ThreadId.make(`busy-${index}`),
              branch: "busy",
              worktreePath: underWorktrees(fixture, `busy-${index}`),
              status: "running",
            }),
          ),
        );
        for (let index = 0; index < 205; index++) {
          yield* fixture.fs.makeDirectory(underWorktrees(fixture, `busy-${index}`));
        }
        const orphans = ["one", "two"].map((name) => underWorktrees(fixture, `repository/${name}`));
        for (const orphan of orphans) {
          yield* fixture.fs.makeDirectory(orphan, { recursive: true });
          yield* fixture.fs.utimes(orphan, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(
          report.entries
            .slice(0, 2)
            .map((entry) => entry.path)
            .sort(),
        ).toEqual(orphans);
        expect(report.counts).toEqual({ removed: 0, kept: 207, failed: 0 });
        expect(report.omittedCount).toBe(7);
      }),
    ),
  );

  it.live.each(["canonical", "win32", "linux"] as const)(
    "skips an ancestor of a referenced thread worktree (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform === "win32" ? "win32" : "linux"),
          );
          fixture.setThreads([]);
          const ancestor = underWorktrees(fixture, `repository/stack`);
          const worktree = `${ancestor}/feature`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
          const alias = `${fixture.repo}/alias`;
          if (platform === "canonical") yield* linkDirectory(worktree, alias);
          fixture.setStoredWorktreePaths([
            platform === "canonical"
              ? alias
              : platform === "win32"
                ? worktree.toUpperCase()
                : worktree,
          ]);
          yield* fixture.fs.utimes(ancestor, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
        }),
      ),
  );

  it.live("continues reporting when a project root cannot be probed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const loop = `${fixture.repo}/loop`;
        yield* linkDirectory(loop, loop);
        fixture.setProjectRoots([fixture.repo, loop]);
        const orphan = underWorktrees(fixture, `repository/orphan`);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 0 }),
        ]);
      }),
    ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = underWorktrees(
            fixture,
            `${location === "nested" ? "repository/" : ""}orphan`,
          );
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* linkDirectory(outside, `${orphan}/linked-directory`);
          yield* linkDirectory(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live.each(["active", "outside-active-snapshot"] as const)(
    "does not report a folder referenced by a thread (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const worktreePath = underWorktrees(fixture, `repository/referenced`);
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "referenced",
            worktreePath,
          ]);
          fixture.setThreads(
            location === "active"
              ? [shell({ branch: "referenced", worktreePath, status: "running" })]
              : [],
          );
          if (location !== "active")
            fixture.setStoredWorktreePaths([fixture.worktree, worktreePath]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries.filter((entry) => entry.threadId === null)).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "nested", "symlink"] as const)(
    "does not report a folder containing a project checkout (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const worktreePath = underWorktrees(fixture, `repository/project-checkout`);
          yield* fixture.fs.makeDirectory(`${worktreePath}/nested`, { recursive: true });
          const alias = `${fixture.repo}/alias`;
          if (location === "symlink") yield* linkDirectory(`${worktreePath}/nested`, alias);
          fixture.setProjectRoots([
            fixture.repo,
            location === "exact"
              ? worktreePath
              : location === "nested"
                ? `${worktreePath}/nested`
                : alias,
          ]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "contains", "symlink"] as const)(
    "does not report project internals under a custom managed root (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const source = `${fixture.repo}/src`;
          yield* fixture.fs.makeDirectory(`${source}/nested/deep`, { recursive: true });
          const alias = underWorktrees(fixture, `project-alias`);
          if (location === "symlink") {
            yield* linkDirectory(fixture.repo, alias);
            fixture.setProjectRoots([alias]);
          }
          if (location === "contains") fixture.setProjectRoots([fixture.repo, `${source}/nested`]);
          fixture.setSettings({
            worktreesDirectory: location === "contains" ? source : fixture.repo,
          });
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(`${source}/nested/deep`)).toBe(true);
        }),
      ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, customFolderOutcome: "removed" },
    { home: "a git worktree's dev", worktreeHome: true, customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.t3` : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = NodePath.join(customFolder, "seeded");
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );

  it.live("skips symbolic links at both directory levels and disabled cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const outside = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.makeDirectory(NodePath.join(outside, "checkout"));
        const projectDirectory = underWorktrees(fixture, `repository`);
        yield* fixture.fs.makeDirectory(projectDirectory);
        yield* linkDirectory(outside, underWorktrees(fixture, `linked-project`));
        yield* linkDirectory(
          NodePath.join(outside, "checkout"),
          NodePath.join(projectDirectory, "linked-checkout"),
        );
        yield* linkDirectory(
          NodePath.join(outside, "missing"),
          NodePath.join(projectDirectory, "dangling-link"),
        );
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        const orphan = NodePath.join(projectDirectory, "orphan");
        yield* fixture.fs.makeDirectory(orphan);
        fixture.disable();
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("reports ordinary folders with an honest reason and keeps their files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const folder = underWorktrees(fixture, `repository/leftover`);
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(folder, "payload"), "leftover data");
        yield* fixture.fs.utimes(folder, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, NodePath.join(folder, "payload")),
            reason: "No thread uses this folder, and it isn't a git worktree",
          }),
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.readFileString(NodePath.join(folder, "payload"))).toBe(
          "leftover data",
        );
      }),
    ),
  );

  it.live("reports linked worktrees nested deeper inside a plain folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = NodePath.join(fixture.config.worktreesDir, "repository", "replay");
        const deep = NodePath.join(fixture.config.worktreesDir, "repository", "deep");
        const worktrees = [NodePath.join(deep, "a", "b"), NodePath.join(replay, "1376")];
        for (const [index, worktree] of worktrees.entries()) {
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            `nested-${index}`,
            worktree,
          ]);
        }
        for (const folder of [...worktrees, NodePath.join(deep, "a"), deep, replay]) {
          yield* fixture.fs.utimes(folder, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(
          report.entries
            .map((entry) => ({ path: entry.path, reason: entry.reason }))
            .sort((left, right) => String(left.path).localeCompare(String(right.path))),
        ).toEqual(worktrees.map((path) => ({ path, reason: "No thread uses this worktree" })));
      }),
    ),
  );

  it.live("still reports a plain folder whose nested worktree registration is stale", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = NodePath.join(fixture.config.worktreesDir, "repository", "replay");
        const worktree = NodePath.join(replay, "1376");
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "locked", worktree]);
        yield* fixture.command(fixture.repo, ["worktree", "lock", worktree]);
        yield* fixture.fs.rename(worktree, NodePath.join(replay, "moved"));
        yield* fixture.fs.makeDirectory(worktree);
        yield* fixture.fs.utimes(replay, 1, 1);
        expect((yield* fixture.service.runNow).entries.map((entry) => entry.path)).toEqual([
          replay,
        ]);
      }),
    ),
  );

  it.live("does not report nested worktrees inside a project checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const project = NodePath.join(
          fixture.config.worktreesDir,
          "repository",
          "replay",
          "project",
        );
        const worktree = NodePath.join(project, "nested");
        yield* fixture.fs.makeDirectory(project, { recursive: true });
        fixture.setProjectRoots([fixture.repo, project]);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
        for (const folder of [worktree, project]) yield* fixture.fs.utimes(folder, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
      }),
    ),
  );

  it.effect(
    "measures new orphans first and rotates cached refreshes when the budget runs out, not counting discovery",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const clock = yield* Clock.Clock;
          let now = NOW_MS;
          let parent: string | undefined;
          let slowDirectory: string | undefined;
          let slowDiscovery: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              currentTimeMillis: Effect.sync(() => now),
            }),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                fs.readDirectory(directory, options).pipe(
                  Effect.map((names) => {
                    if (directory === slowDirectory || directory === slowDiscovery) now += 30_000;
                    return directory === parent ? names.sort() : names;
                  }),
                ),
            }),
          );
          fixture.setThreads([]);
          parent = NodePath.join(fixture.config.worktreesDir, "repository");
          const cached = NodePath.join(parent, "a-cached");
          const later = NodePath.join(parent, "b-cached");
          const discovered = NodePath.join(parent, "c-discovered");
          for (const directory of [cached, later]) {
            yield* fs.makeDirectory(NodePath.join(directory, "build"), { recursive: true });
            yield* fs.utimes(directory, 1, 1);
          }
          const bundle = NodePath.join(later, "build", "bundle.js");
          yield* fs.writeFileString(bundle, "x".repeat(64 * 1024));
          const size = yield* allocatedBytes(fs, bundle);
          const first = yield* fixture.service.runNow;
          expect(first.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDirectory = NodePath.join(cached, "build");
          yield* fs.remove(bundle);
          yield* fs.makeDirectory(discovered);
          yield* fs.utimes(discovered, 1, 1);
          const second = yield* fixture.service.runNow;
          expect(second.entries.find((entry) => entry.path === discovered)?.bytes).toBe(0);
          expect(second.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDiscovery = parent;
          const third = yield* fixture.service.runNow;
          expect(third.entries.find((entry) => entry.path === later)?.bytes).toBe(0);
        }),
      ),
  );

  it.live("retains the last orphan size on a failed refresh and can refresh it later", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let unreadable: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              fs.readDirectory(
                directory === unreadable
                  ? NodePath.join(directory, "missing-directory")
                  : directory,
                options,
              ),
          }),
        );
        fixture.setThreads([]);
        const orphan = NodePath.join(fixture.config.worktreesDir, "repository", "orphan");
        const build = NodePath.join(orphan, "build");
        const bundle = NodePath.join(build, "bundle.js");
        yield* fs.makeDirectory(build, { recursive: true });
        yield* fs.writeFileString(bundle, "build output");
        yield* fs.utimes(orphan, 1, 1);
        const size = yield* allocatedBytes(fs, bundle);
        const orphanBytes = Effect.map(
          fixture.service.runNow,
          (report) => report.entries.find((entry) => entry.path === orphan)?.bytes,
        );
        expect(yield* orphanBytes).toBe(size);
        yield* fs.remove(bundle);
        unreadable = build;
        expect(yield* orphanBytes).toBe(size);
        unreadable = undefined;
        expect(yield* orphanBytes).toBe(0);
      }),
    ),
  );

  it.live("continues after an inaccessible directory's git probe", (context) =>
    runCleanupTest(
      Effect.gen(function* () {
        if ((yield* HostProcess.isWindows) || (yield* HostProcess.UserId) === 0)
          return context.skip();
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const blocked = underWorktrees(fixture, `a-inaccessible`);
        const orphan = underWorktrees(fixture, `z-repository/orphan`);
        yield* fixture.fs.makeDirectory(blocked);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(orphan, "file"), "x");
        yield* fixture.fs.chmod(blocked, 0);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow.pipe(
          Effect.ensuring(fixture.fs.chmod(blocked, 0o700).pipe(Effect.orDie)),
        );
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: orphan,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, NodePath.join(orphan, "file")),
          }),
        ]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each(["win32", "linux"] as const)(
    "compares thread paths with host casing rules and excludes existing projects (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          fixture.setThreads([]);
          const parent = underWorktrees(fixture, `repository`);
          const referenced = NodePath.join(parent, "Referenced");
          const project = `${parent}/Project`;
          const nested = `${parent}/Nested`;
          for (const folder of [referenced, project, nested]) {
            yield* fixture.fs.makeDirectory(`${folder}/child`, { recursive: true });
            yield* fixture.fs.utimes(folder, 1, 1);
          }
          caseVariant = NodePath.join(parent, "REFERENCED");
          fixture.setStoredWorktreePaths([fixture.worktree, caseVariant]);
          fixture.setProjectRoots([fixture.repo, project, `${nested}/child`]);
          const report = yield* fixture.service.runNow;
          expect(report.entries.map((entry) => entry.path).sort()).toEqual(
            platform === "win32" ? [] : [referenced],
          );
        }),
      ),
  );

  it.live.each([
    ["win32", "cwd"],
    ["win32", "worktreePath"],
    ["linux", "cwd"],
    ["linux", "worktreePath"],
  ] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          caseVariant = NodePath.join(NodePath.dirname(fixture.worktree), "FEATURE");
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: caseVariant, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: caseVariant },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live.each(["win32", "linux"] as const)(
    "matches a provider session at the worktree root with host casing rules (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          caseVariant = NodePath.join(NodePath.dirname(fixture.worktree), "FEATURE");
          fixture.setOpenSessionCwd(caseVariant);
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Provider session is still open" }
              : { outcome: "removed" },
          );
        }),
      ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect.each([true, false])(
    "sweeps on runtime retirement rather than live error metadata, worktreeOnDelete=%s",
    (worktreeOnDelete) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeOnDelete,
          });
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, deletedAt: at(0) }),
          ]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
          const events = yield* Queue.unbounded<{
            readonly event: OrchestrationV2DomainEvent;
            readonly processed: Deferred.Deferred<void>;
          }>();
          yield* fixture.activate(
            Stream.fromQueue(events).pipe(
              Stream.flatMap(({ event, processed }) =>
                Stream.succeed(event).pipe(
                  Stream.concat(
                    // The next pull acknowledges that the listener handled this event.
                    Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            ),
          );
          yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* fixture.service.drain;
          const startupReads = fixture.snapshotReads();
          const publish = Effect.fn("StorageCleanupTest.publish")(function* (
            event: OrchestrationV2DomainEvent,
          ) {
            const processed = yield* Deferred.make<void>();
            yield* Queue.offer(events, { event, processed });
            yield* Deferred.await(processed);
            yield* fixture.service.drain;
          });
          const sessionUpdated = (
            status: "ready" | "error" | "stopped",
            text: string,
          ): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:session:${status}:${text}`),
            type: "provider-session.updated",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: {
              id: ProviderSessionId.make("session-1"),
              driver: ProviderDriverKind.make("pi"),
              providerInstanceId: ProviderInstanceId.make("pi"),
              status,
              cwd: fixture.worktree,
              model: null,
              capabilities: CodexProviderCapabilitiesV2,
              extensionStatuses: text === "" ? [] : [{ key: "watch", text }],
              createdAt: at(-DAY_MS),
              updatedAt: at(0),
              lastError: status === "error" ? "Rate limited" : null,
            },
          });
          yield* publish(sessionUpdated("ready", "Watching"));
          expect(fixture.snapshotReads()).toBe(startupReads);
          expect(fixture.sessionLiveChecks()).toBe(0);
          for (let index = 0; index < 5; index++) {
            yield* publish(sessionUpdated("error", `Watching ${index} files`));
            expect(fixture.snapshotReads()).toBe(startupReads);
          }
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 5 : 0);

          // Release removes the live entry before publishing its final error update.
          fixture.setSessionLive(false);
          yield* publish(sessionUpdated("error", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          yield* publish(sessionUpdated("stopped", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          fixture.setSessionLive(true);
          yield* publish({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: { ...shell({ deletedAt: at(0) }), lastVisitedAt: null },
          });
          // Deletion always sweeps so the deleted thread's checkpoint refs are pruned.
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete) + 1);
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);
        }),
      ),
  );
  it.effect("keeps an archived checkout without a completed run even after its age threshold", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestRunId: RunId.make("run-1"),
            status: "failed",
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 0, failed: 0 },
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        const page = yield* fixture.service.worktreeQueue({});
        expect(page.entries[0]).toMatchObject({
          action: null,
          hold: "The most recent run has not completed.",
        });
      }),
    ),
  );
  it.effect.each([
    { found: "is empty", file: null, outcome: "removed", reason: "Inactive for 30 days" },
    { found: "has files", file: "notes.md", outcome: "kept", reason: "Has local files (notes.md)" },
  ] as const)(
    "removes an idle No project thread's scratch folder past the retention only when it is empty ($found)",
    ({ file, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = NodePath.join(fixture.config.baseDir, "scratch");
          const folder = NodePath.join(scratchRoot, "quiet-otter");
          yield* fixture.fs.makeDirectory(folder, { recursive: true });
          if (file !== null)
            yield* fixture.fs.writeFileString(NodePath.join(folder, file), "scratch\n");
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({ path: folder, outcome, reason }),
          ]);
          expect(yield* fixture.fs.exists(folder)).toBe(file !== null);
        }),
      ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    {
      name: "a Git repository of its own",
      repository: ".git",
      reason: "Contains a nested Git repository",
    },
    {
      name: "a scheduled task",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      repository,
      scheduled,
      reason,
    }: {
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = NodePath.join(fixture.config.baseDir, "scratch");
          const folder = NodePath.join(scratchRoot, "quiet-otter");
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(NodePath.join(folder, "notes.md"), "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = NodePath.join(scratchRoot, "leftover");
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(NodePath.join(folder, "notes.md"))).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".git"));
        yield* fixture.fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules"));
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(NodePath.join(fixture.worktree, "node_modules"))).toBe(
          true,
        );
      }),
    ),
  );
  it.live.skipIf(isWindowsHost)(
    "keeps reporting git metadata that could not be deleted until its owner removes it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const { service, fs, worktree } = fixture;
          const { leftovers } = yield* addUndeletableMetadata(fixture, worktree);

          const report = yield* service.runNow;

          const [leftover] = yield* leftovers;
          expect(report.entries.map(({ path, outcome }) => ({ path, outcome }))).toEqual([
            { path: worktree, outcome: "removed" },
            { path: leftover, outcome: "kept" },
          ]);
          expect(yield* fs.exists(worktree)).toBe(false);
          fixture.undeletable.clear();
          const later = yield* service.runNow;
          expect(later.entries).toEqual([
            expect.objectContaining({
              path: leftover,
              outcome: "kept",
              reason: "Holds files that changed during the removal or could not be deleted",
            }),
          ]);
          expect((yield* service.runNow).entries).toEqual(later.entries);
          expect(yield* fs.readFileString(NodePath.join(leftover!, "FETCH_HEAD"))).toBe("x\n");
          yield* fs.remove(leftover!, { recursive: true });
          expect((yield* service.runNow).entries).toEqual([]);
        }),
      ),
  );
  it.live.runIf(isWindowsHost)(
    "leaves a worktree whole while another program holds a file in its git metadata",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const index = (yield* command(worktree, [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "index",
          ])).stdout.trim();

          const report = yield* withLockedWindowsFile(index, service.runNow);

          expect(report.entries).toEqual([
            expect.objectContaining({ path: worktree, outcome: "failed" }),
          ]);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* service.runNow).entries).toEqual([
            expect.objectContaining({ path: worktree, outcome: "removed" }),
          ]);
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps a record of leftover git metadata that it cannot read", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config } = yield* cleanupFixture();
        const record = NodePath.join(config.stateDir, "storage-cleanup-leftovers.json");
        yield* fs.writeFileString(record, "{");

        const report = yield* service.runNow;

        expect(report.entries).toContainEqual(
          expect.objectContaining({ path: record, outcome: "failed" }),
        );
        expect(yield* fs.readFileString(record)).toBe("{");
      }),
    ),
  );
  it.live("does not report recorded git metadata that a worktree uses again", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, worktree, command } = yield* cleanupFixture();
        yield* fs.writeFileString(NodePath.join(worktree, ".env"), "secret\n");
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const entry: StorageCleanupReportEntry = {
          kind: "worktree",
          outcome: "failed",
          reason: "earlier removal",
          path: worktree,
          projectPath: null,
          threadId: null,
          threadTitle: null,
          bytes: null,
          files: null,
        };
        yield* fs.writeFileString(
          NodePath.join(config.stateDir, "storage-cleanup-leftovers.json"),
          JSON.stringify([{ adminDir, entry }]),
        );

        const report = yield* service.runNow;

        expect(report.entries).toEqual([
          expect.objectContaining({ path: worktree, reason: "Has ignored files (.env)" }),
        ]);
      }),
    ),
  );
  it.live("skips a stored worktree path whose parent is a regular file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const legacyRoot = underWorktrees(fixture, `legacy-root`);
        yield* fixture.fs.writeFileString(legacyRoot, "");
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: `${legacyRoot}/stored-workspace` }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([]);
        expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
      }),
    ),
  );
  it.live.each([
    "replaced parent",
    "registration remains",
    "branch moved",
    "removed by Git",
    "empty sibling owned outside cleanup",
    "missing parent",
    "withdrawn before receipt read",
    "withdrawn before receipt rename",
  ] as const)("reconciles a claimed release after interruption (%s)", (state) =>
    runCleanupTest(
      Effect.gen(function* () {
        const ownershipStore = yield* WorktreeOwnershipStore;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            completeRelease: (input) =>
              state === "withdrawn before receipt rename"
                ? ownershipStore
                    .setReleaseStage({
                      worktreePath: input.worktreePath,
                      claimToken: input.claimToken,
                      state: "active",
                      releaseStage: null,
                      requestJson: null,
                      holdReason: null,
                    })
                    .pipe(Effect.andThen(ownershipStore.completeRelease(input)))
                : ownershipStore.completeRelease(input),
          }),
        );
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        yield* ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const parent = NodePath.dirname(fixture.worktree);
        const moved = NodePath.join(fixture.repo, "original-checkout");
        const stage = windowsRemovalStage(fixture.worktree);
        if (state === "replaced parent") {
          yield* fixture.fs.rename(parent, NodePath.join(fixture.repo, "original-checkout-parent"));
          yield* fixture.fs.writeFileString(parent, "replacement");
        } else if (state === "registration remains") {
          yield* fixture.fs.rename(fixture.worktree, moved);
        } else if (state === "branch moved") {
          yield* fixture.command(fixture.repo, ["worktree", "move", "--", fixture.worktree, moved]);
        } else {
          yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
          if (state === "missing parent") yield* Effect.promise(() => NodeFSP.rmdir(parent));
          if (state === "empty sibling owned outside cleanup")
            yield* fixture.fs.makeDirectory(stage);
        }
        if (state === "withdrawn before receipt read")
          fixture.setBeforeRemoval(
            Effect.gen(function* () {
              const current = yield* ownershipStore.getWorkspace(fixture.worktree);
              expect(
                yield* ownershipStore.setReleaseStage({
                  worktreePath: fixture.worktree,
                  claimToken: current?.releaseClaimToken,
                  state: "active",
                  releaseStage: null,
                  requestJson: null,
                  holdReason: null,
                }),
              ).toBe(true);
            }).pipe(Effect.orDie),
          );

        const emptySibling = state === "empty sibling owned outside cleanup";
        const report = yield* emptySibling
          ? fixture.service.runNow.pipe(Effect.provideService(HostProcess.Platform, "win32"))
          : fixture.service.runNow;
        if (state === "removed by Git" || state === "missing parent" || emptySibling) {
          if (emptySibling) expect(yield* fixture.fs.readDirectory(stage)).toEqual([]);
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "released",
            releaseStage: "released",
            requestJson: contents,
          });
          expect(report.entries).toEqual([]);
          expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
          return;
        }
        if (
          state === "withdrawn before receipt read" ||
          state === "withdrawn before receipt rename"
        ) {
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: null,
          });
          expect(report.entries).toMatchObject([
            {
              outcome: "kept",
              reason: "Owner withdrew or replaced the release request",
            },
          ]);
          return;
        }
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
          requestJson: contents,
        });
        if (state === "replaced parent")
          expect(yield* fixture.fs.readFileString(parent)).toBe("replacement");
        if (state === "branch moved") {
          expect((yield* fixture.command(moved, ["branch", "--show-current"])).stdout.trim()).toBe(
            "feature",
          );
          expect(yield* fixture.fs.readFileString(NodePath.join(moved, "tracked.txt"))).toBe(
            "original\n",
          );
        }
        expect(report.entries).toMatchObject([
          {
            threadId: owner.id,
            outcome: "kept",
            reason:
              state === "replaced parent"
                ? "Cannot resolve checkout for release request"
                : state === "branch moved"
                  ? "Git lists the requested branch under a different path spelling. Check git worktree list --porcelain for a moved checkout or path alias"
                  : "Git still lists the missing checkout path. Inspect its registration with git worktree list --porcelain",
          },
        ]);
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );

  it.live.skipIf(!symlinksSupported)(
    "reports allocated bytes of single-link files without following symlinks",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree } = yield* cleanupFixture();
          yield* fs.writeFileString(`${worktree}/notes.txt`, "unsaved");
          const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
            allocatedBytes(fs, `${worktree}/${name}`),
          );
          const outside = yield* fs.makeTempDirectoryScoped();
          yield* fs.writeFileString(`${outside}/external`, "must not count");
          yield* fs.writeFileString(`${outside}/store-file`, "shared ".repeat(10_000));
          yield* fs.makeDirectory(`${worktree}/node_modules/nested`, { recursive: true });
          yield* fs.writeFileString(`${worktree}/node_modules/nested/file`, "count me");
          sizes.push(yield* allocatedBytes(fs, `${worktree}/node_modules/nested/file`));
          yield* fs.link(`${outside}/store-file`, `${worktree}/node_modules/hardlinked`);
          yield* linkDirectory(outside, `${worktree}/node_modules/directory-link`);
          yield* fs.symlink(`${outside}/external`, `${worktree}/node_modules/file-link`);
          yield* fs.symlink(`${outside}/missing`, `${worktree}/node_modules/dangling-link`);
          const report = yield* service.runNow;
          const bytes = sizes.reduce((sum, size) => sum + size, 0);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            retainedBytes: bytes,
            files: null,
          });
          expect(report.bytesFreed).toBe(0);
          expect(yield* fs.readFileString(`${outside}/external`)).toBe("must not count");
          expect(yield* fs.readFileString(`${outside}/store-file`)).toBe("shared ".repeat(10_000));
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live.each(["same-device", "other-device", "no-manifest"] as const)(
    "counts the pnpm virtual store only when its store forces copies (%s)",
    (store) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "pnpm-store-" });
          const statted: string[] = [];
          const { service, worktree } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              lstat: (target) => {
                statted.push(target);
                return fs.lstat(target);
              },
              stat: (target) =>
                fs
                  .stat(target)
                  .pipe(
                    Effect.map((info) =>
                      store === "other-device" && target === storeDir
                        ? { ...info, dev: info.dev + 1n }
                        : info,
                    ),
                  ),
            }),
          );
          const nodeModules = NodePath.join(worktree, "node_modules");
          yield* fs.writeFileString(`${worktree}/notes.txt`, "unsaved");
          yield* fs.makeDirectory(`${nodeModules}/.pnpm/pkg@1.0.0`, { recursive: true });
          yield* fs.makeDirectory(`${nodeModules}/.vite`);
          yield* fs.writeFileString(
            `${nodeModules}/.pnpm/pkg@1.0.0/index.js`,
            "clone ".repeat(10_000),
          );
          yield* fs.writeFileString(`${nodeModules}/.vite/deps.js`, "cache");
          if (store !== "no-manifest")
            yield* fs.writeFileString(
              `${nodeModules}/.modules.yaml`,
              JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
            );
          const counted = [
            ...(yield* fs.readDirectory(worktree)).flatMap((name) =>
              name === "node_modules" ? [] : [`${worktree}/${name}`],
            ),
            `${nodeModules}/.vite/deps.js`,
            ...(store === "no-manifest" ? [] : [`${nodeModules}/.modules.yaml`]),
            ...(store === "same-device" ? [] : [`${nodeModules}/.pnpm/pkg@1.0.0/index.js`]),
          ];
          const bytes = (yield* Effect.forEach(counted, (file) => allocatedBytes(fs, file))).reduce(
            (sum, size) => sum + size,
            0,
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "kept", retainedBytes: bytes });
          expect(
            statted.includes(NodePath.join(nodeModules, ".pnpm", "pkg@1.0.0", "index.js")),
          ).toBe(store !== "same-device");
        }),
      ),
  );
  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        yield* fs.writeFileString(`${worktree}/notes.txt`, "unsaved");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withWorkspaceLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("removes a worktree whose .git file git-annex replaced with a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { service, worktree, fs } = fixture;
        yield* annexWorktree(fixture, worktree);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.effect.each(["progressing", "stalled"] as const)(
    "bounds a %s inspection by its filesystem progress",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const entered = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
          const resume = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
          const directories: string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                Effect.gen(function* () {
                  const index = directories.indexOf(directory);
                  if (index >= 0) {
                    yield* Deferred.succeed(entered[index]!, undefined);
                    yield* Deferred.await(resume[index]!);
                  }
                  return yield* fs.readDirectory(directory, options);
                }),
            }),
          );
          directories.push(fixture.worktree, NodePath.join(fixture.worktree, "nested"));
          yield* fs.makeDirectory(directories[1]!);
          yield* TestClock.setTime(NOW_MS);
          const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
          for (const index of [0, 1]) {
            yield* Deferred.await(entered[index]!);
            yield* TestClock.adjust(
              index === 1 && scenario === "stalled" ? "31 seconds" : "18 seconds",
            );
            yield* Deferred.succeed(resume[index]!, undefined);
          }
          expect((yield* Fiber.join(sweep)).entries[0]?.outcome).toBe(
            scenario === "stalled" ? "kept" : "removed",
          );
        }),
      ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes a worktree whose packages take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const entered = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
        const slowPaths: string[] = [];
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files:
        // total walk exceeds 30 seconds while each filesystem step finishes within the stall bound.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                const index = slowPaths.indexOf(target);
                if (index >= 0 && (yield* Deferred.succeed(entered[index]!, undefined))) {
                  yield* Effect.sleep("18 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules", "pkg"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "node_modules", "pkg", "index.js"),
          "export {};\n",
        );
        const realWorktree = yield* fs.realPath(fixture.worktree);
        slowPaths.push(
          NodePath.join(realWorktree, "node_modules"),
          NodePath.join(realWorktree, "node_modules", "pkg"),
        );
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        for (const index of [0, 1]) {
          yield* Deferred.await(entered[index]!);
          yield* TestClock.adjust("18 seconds");
        }
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect("removes a worktree owned by a repository other than the project root", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const { fs, command, config } = fixture;
        const oldRepo = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-old-repo-" }),
        );
        yield* command(oldRepo, ["init", "-b", "main"]);
        yield* command(oldRepo, ["config", "user.email", "cleanup@example.test"]);
        yield* command(oldRepo, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(NodePath.join(oldRepo, "tracked.txt"), "original\n");
        yield* command(oldRepo, ["add", "."]);
        yield* command(oldRepo, ["commit", "-m", "initial"]);
        yield* fs.makeDirectory(NodePath.join(config.worktreesDir, "old-repo"), {
          recursive: true,
        });
        const oldWorktree = NodePath.join(config.worktreesDir, "old-repo", "feature");
        yield* command(oldRepo, ["worktree", "add", "-b", "feature", oldWorktree]);
        fixture.setThreads([shell({ branch: "feature", worktreePath: oldWorktree })]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === oldWorktree)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(oldWorktree)).toBe(false);
        expect((yield* command(oldRepo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
          toGitMetadataPath(oldWorktree),
        );
      }),
    ),
  );
  it.effect.each([
    [
      "its owner's branch is cleared",
      (worktree: string) => [shell({ branch: null, worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its owner's branch changes",
      (worktree: string) => [shell({ branch: "other", worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its thread starts",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree, status: "running" }),
      ],
    ],
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
    [
      "an archived thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({
          id: ThreadId.make("thread-2"),
          branch: "feature",
          worktreePath: worktree,
          archivedAt: at(-DAY_MS),
        }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a worktree for a live session in a missing folder under its stored alias", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
        yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
        fixture.setThreads([shell({ branch: "feature", worktreePath: `${linkedParent}/feature` })]);
        fixture.setOpenSessionCwd(`${linkedParent}/feature/removed-folder`);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("waits out the server's own index refresh before calling the index locked", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command, setOnIndexRefreshWait } = yield* cleanupFixture();
        const adminDir = NodePath.resolve(
          (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim(),
        );
        const lock = NodePath.join(adminDir, "index.lock");
        // A new checkout's background refresh swaps its index in under index.lock.
        yield* fs.writeFileString(lock, "");
        const waited: string[] = [];
        setOnIndexRefreshWait((gitDir) =>
          Effect.gen(function* () {
            // The wait takes any spelling of the folder; Git for Windows prints forward slashes.
            waited.push(NodePath.resolve(gitDir));
            const refreshing = yield* fs.exists(lock);
            if (refreshing) yield* fs.remove(lock);
            return refreshing;
          }).pipe(Effect.orDie),
        );

        const report = yield* service.runNow;

        expect(report.entries[0]).toMatchObject({ path: worktree, outcome: "removed" });
        expect(new Set(waited)).toEqual(new Set([adminDir]));
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, fullStatusCalls, threadBranches } =
          yield* cleanupFixture();
        const changed = { outcome: "kept", reason: "Repository or branch changed" };
        yield* command(worktree, ["switch", "--orphan", "other"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        yield* command(worktree, ["switch", "feature"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = (yield* service.runNow).entries[0];
        expect(locked).toMatchObject({
          outcome: "failed",
          projectPath: repo,
          path: worktree,
          threadId: "thread-1",
          threadTitle: "Thread",
        });
        expect(locked?.reason).toContain("Git index is locked");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        yield* overwriteGitFile(fs, `${worktree}/.git`, "gitdir: /missing-git-directory\n");
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* overwriteGitFile(fs, `${worktree}/.git`, gitFile);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
      }),
    ),
  );
  it.live.each(["inactive", "deleted"] as const)(
    "keeps the edits that a merge stashed (%s chat)",
    (chat) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setDeletedThreads, setThreads } =
            yield* cleanupFixture();
          if (chat === "deleted") {
            setDeletedThreads([
              shell({ branch: "feature", worktreePath: worktree, deletedAt: at(-DAY_MS) }),
            ]);
            setThreads([]);
          }
          yield* command(worktree, ["branch", "topic", "main"]);
          yield* command(worktree, ["checkout", "topic"]);
          yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
          yield* command(worktree, ["checkout", "feature"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
          yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* command(worktree, ["stash", "list"])).stdout).toBe("");

          const entry = (yield* service.runNow).entries[0];

          expect(entry).toMatchObject({ outcome: "kept", reason: "Has an unfinished merge" });
          yield* command(worktree, ["merge", "--abort"]);
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        }),
      ),
  );
  it.live("removes a worktree once its cherry-pick and git am are over", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const patches = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-patches-" });
        yield* command(repo, ["format-patch", "--root", "-1", "-o", patches, "main"]);
        const [patch] = yield* fs.readDirectory(patches);
        const stopsAt = (args: string[]) =>
          Effect.gen(function* () {
            expect((yield* Effect.result(command(worktree, args)))._tag).toBe("Failure");
            expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
            return (yield* service.runNow).entries[0];
          });

        const picked = yield* stopsAt(["cherry-pick", "main"]);
        yield* command(worktree, ["cherry-pick", "--abort"]);
        const applied = yield* stopsAt(["am", NodePath.join(patches, patch!)]);
        yield* command(worktree, ["am", "--abort"]);

        expect(picked).toMatchObject({
          outcome: "kept",
          reason: "Has an unfinished cherry-pick",
        });
        expect(applied).toMatchObject({
          outcome: "kept",
          reason: "Has an unfinished rebase or git am",
        });
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([".env", "notes.txt", "tracked.txt"] as const)(
    "protects local file %s during manual cleanup",
    (file) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree } = yield* cleanupFixture();
          expect(yield* service.latestReport).toBeNull();
          yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
          const report = yield* service.runNow;
          yield* service.drain;
          expect(report.trigger).toBe("manual");
          expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
            {
              outcome: "kept",
              path: worktree,
              threadId: "thread-1",
              threadTitle: "Thread",
              bytes: null,
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fs.exists(worktree)).toBe(true);
          expect(yield* service.latestReport).toEqual(report);
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
        }),
      ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["Unicode project branch", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        const projectBranch = state === "Unicode project branch" ? "main\u00a0" : "trunk";
        yield* command(repo, ["branch", "-m", "main", projectBranch]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged" || state === "Unicode project branch") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          if (state === "Unicode project branch")
            yield* command(repo, ["branch", "main", "feature"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  it.live(
    "discovers trunk without a remote HEAD or tracking ref and removes an integrated worktree",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* command(repo, ["update-ref", "-d", "refs/remotes/origin/trunk"]);
          expect((yield* command(repo, ["for-each-ref", "refs/remotes/origin"])).stdout).toBe("");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "removed",
            reason: "Its changes are on the default branch",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live.each([
    ["cherry-picked", "removed", "Its changes are on the default branch"],
    ["cherry-picked with an extra commit", "kept", "Has commits beyond the default branch"],
    // Its slot is free and its chat may settle, but deleting needs the change on the branch now.
    ["cherry-picked and then overlapped", "kept", "Has commits beyond the default branch"],
  ] as const)(
    "a worktree whose commit reached the default branch by %s is %s",
    ([state, outcome, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "shipped work\n");
          yield* command(worktree, ["commit", "-am", "shipped work"]);
          const shipped = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
          // -x changes the message: a pick in the same second as its commit would get the same SHA.
          yield* command(repo, ["cherry-pick", "-x", shipped]);
          expect((yield* command(repo, ["rev-parse", "main"])).stdout.trim()).not.toBe(shipped);
          if (state === "cherry-picked and then overlapped") {
            yield* fs.writeFileString(`${repo}/tracked.txt`, "later work\n");
            yield* command(repo, ["commit", "-am", "later work"]);
          }
          yield* command(repo, ["push", "origin", "main:main"]);
          yield* command(repo, ["fetch", "origin"]);
          yield* command(repo, ["remote", "set-head", "origin", "main"]);
          if (state === "cherry-picked with an extra commit") {
            yield* fs.writeFileString(`${worktree}/extra.txt`, "extra\n");
            yield* command(worktree, ["add", "extra.txt"]);
            yield* command(worktree, ["commit", "-m", "extra"]);
          }

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome, reason });
          expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live(
    "keeps worktree commits present on nondefault main but absent from advertised trunk",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          yield* command(repo, ["push", "origin", "feature:main"]);
          expect(
            (yield* command(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]).pipe(Effect.exit))
              ._tag,
          ).toBe("Failure");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Has commits beyond the default branch",
          });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("unmerged work\n");
        }),
      ),
  );
  it.live("keeps the worktree when the remote default is unavailable even if main exists", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "trunk"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        // The remote HEAD names an unborn trunk; main exists but is not its default.
        yield* command(repo, ["push", "origin", "main"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Default branch is unavailable",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps the worktree and reports the failure when the unmerged-commit count fails", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        const { service, fs, repo, worktree, command, setThreads } = fixture;
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "shipped work\n");
        yield* command(worktree, ["commit", "-am", "shipped work"]);
        yield* command(repo, ["push", "origin", "main:main"]);
        yield* command(repo, ["fetch", "origin"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        fixture.failUnmergedCount(true);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("branch is unreadable");
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );

  it.live("fetches a failing default branch once per sweep and names the broken local ref", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          worktree,
          command,
          setThreads,
          setStoredWorktreePaths,
          trackingBranchFetches,
        } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        const second = `${worktree}-2`;
        yield* command(repo, ["worktree", "add", "-b", "feature-2", second]);
        setStoredWorktreePaths([worktree, second]);
        setThreads([
          shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          shell({
            id: ThreadId.make("thread-2"),
            branch: "feature-2",
            worktreePath: second,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "remote only"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["reset", "--hard", "HEAD~1"]);
        yield* command(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        const trackingRef = yield* fs.readFileString(`${repo}/.git/refs/remotes/origin/main`);
        yield* fs.writeFileString(`${repo}/.git/refs/remotes/origin/main 2`, trackingRef);
        const report = yield* service.runNow;
        expect(trackingBranchFetches()).toBe(1);
        expect(report.entries).toHaveLength(2);
        for (const entry of report.entries) {
          expect(entry.outcome).not.toBe("removed");
          expect(entry.reason).toContain("broken local ref");
        }
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.exists(second)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["a tracked file", "tracked.txt", " M tracked.txt\n"],
    ["a private file", ".env", ""],
  ] as const)("keeps %s written after the last inspection", ([, name, status]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, fs, command, writeDuringRemoval } = yield* cleanupFixture();
        const late = NodePath.join(worktree, name);
        writeDuringRemoval(NodePath.join(worktree, "tracked.txt"), () =>
          NodeFSP.writeFile(late, "late edit\n"),
        );

        const report = yield* service.runNow;

        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: expect.stringMatching(/^Files changed during removal /),
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.readFileString(late)).toBe("late edit\n");
        expect(yield* fs.exists(NodePath.join(worktree, "tracked.txt"))).toBe(true);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe(status);
      }),
    ),
  );
  it.live("caps entries while preserving totals and prioritizing removals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture();
        const threads = [];
        for (let i = 0; i < 205; i++) {
          const worktreePath = `${worktree}-${i}`;
          yield* fs.makeDirectory(worktreePath);
          threads.push(
            shell({
              id: ThreadId.make(`thread-${i + 2}`),
              branch: "feature",
              worktreePath,
              status: "running",
            }),
          );
        }
        threads.push(shell({ branch: "feature", worktreePath: worktree }));
        setThreads(threads);
        const report = yield* service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(report.omittedCount).toBe(6);
        expect(report.counts).toEqual({ removed: 1, kept: 205, failed: 0 });
        expect(report.entries[0]?.outcome).toBe("removed");
        expect(report.entries[0]?.bytes).toBeGreaterThan(0);
        expect(report.bytesFreed).toBe(report.entries[0]?.bytes);
      }),
    ),
  );
  it.live("keeps staged edits", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  // macOS and Windows file systems reject names that are not valid UTF-8.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps hidden edits to files whose names are not valid UTF-8",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const git = yield* GitVcsDriver.GitVcsDriver;
          // Git unquotes C-quoted paths on stdin, which reaches a name a JS string cannot.
          const quoted = '"bad-\\377.txt"';
          const stdin = (args: string[], input: string) =>
            git.execute({ operation: "cleanup-test", cwd: worktree, args, stdin: input });
          const blob = (content: string) =>
            stdin(["hash-object", "-w", "--stdin"], content).pipe(
              Effect.map((result) => result.stdout.trim()),
            );
          const original = yield* blob("original\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${original}\t${quoted}\n`);
          yield* stdin(["checkout-index", "--stdin"], `${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "bad name"]);
          // The committed content moves on while the file on disk keeps the other version.
          const edited = yield* blob("edited\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${edited}\t${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "edit"]);
          yield* stdin(["update-index", "--assume-unchanged", "--stdin"], `${quoted}\n`);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect((yield* fs.readDirectory(worktree)).some((name) => name.startsWith("bad-"))).toBe(
            true,
          );
        }),
      ),
  );
  it.live("removes worktrees whose flagged files are unchanged or outside a sparse checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["update-index", "--skip-worktree", "tracked.txt"]);
        yield* fs.remove(`${worktree}/tracked.txt`);
        yield* command(worktree, ["update-index", "--assume-unchanged", ".gitignore"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([
    ["missing", "symlink"],
    ["tracked.txt", "symlink"],
    ["missing", "file"],
    ["tracked.txt", "file"],
  ] as const)("compares flagged tracked symlinks by target (%s as a %s)", ([target, kind]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const link = NodePath.join(worktree, "link");
        const usesJunction = isWindowsHost && kind === "symlink";
        const targetRoot = usesJunction ? yield* fs.makeTempDirectoryScoped() : null;
        const expectedTarget = targetRoot === null ? "tracked.txt" : yield* fs.realPath(targetRoot);
        const actualTarget =
          target === "tracked.txt"
            ? expectedTarget
            : targetRoot === null
              ? target
              : NodePath.join(expectedTarget, target);
        // Seed the index directly so this also exercises Git's plain-file link checkout.
        const { stdout } = yield* git.execute({
          operation: "cleanup-test.hash-link-target",
          cwd: worktree,
          args: ["hash-object", "-w", "--stdin"],
          stdin: expectedTarget,
        });
        yield* command(worktree, [
          "update-index",
          "--add",
          "--cacheinfo",
          `120000,${stdout.trim()},link`,
        ]);
        yield* command(worktree, ["commit", "-m", "link"]);
        yield* command(worktree, ["update-index", "--assume-unchanged", "link"]);
        // Without core.symlinks, Git checks a link out as a regular file holding its target.
        if (kind === "file") {
          yield* command(worktree, ["config", "core.symlinks", "false"]);
          yield* fs.writeFileString(link, actualTarget);
        } else if (usesJunction) {
          yield* linkDirectory(actualTarget, link);
        } else {
          yield* fs.symlink(actualTarget, link);
        }
        expect((yield* service.runNow).entries[0]).toMatchObject(
          target === "missing"
            ? { outcome: "kept", reason: expect.stringContaining("(link)") }
            : { outcome: "removed" },
        );
      }),
    ),
  );
  it.live.each([
    ["untracked", "Local changes exceed the inspection limit"],
    ["ignored", "Ignored files exceed the inspection limit"],
  ] as const)(
    "keeps a worktree when its %s file listing exceeds the inspection limit",
    ([kind, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree } = yield* cleanupFixture();
          const files = Array.from({ length: 3000 }, (_, i) =>
            kind === "untracked"
              ? `${worktree}/many/untracked-file-with-a-long-name-${i}.txt`
              : `${worktree}/many/ignored-directory-with-a-long-name-${i}/.env`,
          );
          yield* fs.makeDirectory(`${worktree}/many`);
          yield* Effect.forEach(
            files,
            (file) =>
              Effect.gen(function* () {
                if (kind === "ignored") yield* fs.makeDirectory(file.slice(0, -"/.env".length));
                yield* fs.writeFileString(file, "local\n");
              }),
            { concurrency: 64, discard: true },
          );
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept", reason });
          expect(yield* fs.exists(files[0]!)).toBe(true);
        }),
      ),
  );
  it.live("serializes concurrent requests and returns each run's report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service } = yield* cleanupFixture();
        const reports = yield* Effect.all([service.runNow, service.runNow], {
          concurrency: "unbounded",
        });
        yield* service.drain;
        expect(
          reports.flatMap((report) => report.entries).filter((entry) => entry.kind === "worktree"),
        ).toMatchObject([{ outcome: "removed" }]);
        expect(yield* service.latestReport).toEqual(reports[1]);
      }),
    ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        for (const name of ["one.png", "two.webm"]) {
          const file = config.browserArtifactsDir + "/" + name;
          yield* fs.writeFileString(file, "capture");
          yield* fs.utimes(file, 1, 1);
        }
        for (const name of ["server.log.1", "server.log.2", "server.log"]) {
          const file = config.logsDir + "/" + name;
          yield* fs.writeFileString(file, "log");
          yield* fs.utimes(file, 1, 1);
        }
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: 14,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: 6,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(20);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.exists(config.logsDir + "/server.log")).toBe(true);
        expect(yield* fs.exists(config.logsDir + "/server.log.1")).toBe(false);
        expect(yield* fs.exists(config.logsDir + "/server.log.2")).toBe(false);
      }),
    ),
  );
  it.live.each([
    { kind: "logs", name: "server.log.1", label: "rotated logs" },
    { kind: "browser-artifacts", name: "capture.png", label: "browser artifacts" },
  ] as const)("skips dangling symlinks during $kind cleanup", ({ kind, name, label }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        const directory = kind === "logs" ? `${config.logsDir}/nested` : config.browserArtifactsDir;
        yield* fs.makeDirectory(directory, { recursive: true });
        const expired = `${directory}/${name}`;
        const dangling = `${directory}/00-dangling-${name}`;
        const linked = `${directory}/01-linked-${name}`;
        yield* linkDirectory(NodePath.join(directory, "missing"), dangling);
        yield* linkDirectory(directory, linked);
        yield* fs.writeFileString(expired, "expired");
        yield* fs.utimes(expired, 1, 1);

        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind === kind)).toMatchObject([
          { outcome: "removed", reason: `Removed 1 ${label}`, files: 1, bytes: 7 },
        ]);
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
          `00-dangling-${name}`,
          `01-linked-${name}`,
        ]);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated logs" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* linkDirectory(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* linkDirectory(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("keeps external rotated logs when a scanned directory is replaced by a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const nested = `${yield* fs.realPath(config.logsDir)}/nested`;
        const outside = yield* fs.makeTempDirectoryScoped();
        const expired = `${outside}/server.log.1`;
        yield* fs.makeDirectory(nested);
        yield* fs.writeFileString(expired, "external log");
        yield* fs.utimes(expired, 1, 1);

        const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (directory === nested) {
                  yield* fs.rename(nested, `${nested}-original`);
                  yield* fs.symlink(outside, nested);
                }
                return yield* fs.readDirectory(directory, options);
              }),
          }),
        );
        disable();
        enableFiles();
        const report = yield* service.runNow;
        expect(yield* fs.exists(expired)).toBe(true);
        expect(report.entries.find((entry) => entry.kind === "logs")).toMatchObject({
          outcome: "kept",
          reason: "No expired files",
        });
      }),
    ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* fs.writeFileString(
          NodePath.join(repo, ".git", "worktrees", "feature", "index"),
          "not an index",
        );
        const { entries } = yield* service.runNow;
        expect(entries).toEqual([
          expect.objectContaining({
            kind: "worktree",
            outcome: "failed",
            reason: "git: Git command exited with a non-zero status.",
          }),
          expect.objectContaining({ kind: "browser-artifacts" }),
          expect.objectContaining({ kind: "logs" }),
        ]);
      }),
    ),
  );
  it.live("keeps a worktree that its owner locked, and says why", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["worktree", "lock", "--reason", "on a stick", worktree]);
        const { entries } = yield* service.runNow;
        expect(entries).toEqual([
          expect.objectContaining({
            outcome: "kept",
            reason: "The worktree is locked: on a stick",
          }),
        ]);
        expect(yield* fs.exists(NodePath.join(worktree, "tracked.txt"))).toBe(true);
      }),
    ),
  );
});
