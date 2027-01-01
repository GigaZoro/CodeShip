// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { isDarwinHost } from "@t3tools/shared/testing/hostPlatform";
import { queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  at,
  cleanupFixture,
  runCleanupTest,
  shell,
  submoduleCleanupFixture,
} from "./storageCleanup.testkit.ts";

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live(
  "nested repository refuses --save-ignored and holds --no-save-ignored until removed, then cleanup removes the worktree",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("delivered");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const devRepo = NodePath.join(
          fixture.worktree,
          ".t3",
          "provider-homes",
          "codex",
          ".tmp",
          "plugins",
        );
        yield* fixture.fs.writeFileString(
          NodePath.join(fixture.repo, ".git/info/exclude"),
          ".t3/\n",
        );
        yield* fixture.fs.makeDirectory(NodePath.join(devRepo, ".git"), { recursive: true });
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        const refusal = yield* queueWorktreeRelease({ ...input, saveIgnored: true }).pipe(
          Effect.flip,
        );
        expect(refusal.message).toContain(".t3/provider-homes/codex/.tmp/plugins");
        expect(refusal.message).toMatch(/nested repository/i);

        // Retrying without --save-ignored while the nested repository remains still holds cleanup.
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);

        // Clearing the named regenerable dev folder lets ordinary release remove the worktree.
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".t3"), { recursive: true });
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
);

it.live.each(["worktree", "repository", "uppercase", "bare"] as const)(
  "keeps an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const nested = `${worktree}/dist/nested`;
        if (kind === "worktree" || kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("keeps a worktree whose ignored folder holds a gitfile pointing nowhere", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      // Packages such as conda-forge's `referencing` ship a test suite's dangling gitlink.
      yield* fs.makeDirectory(`${worktree}/dist/suite`, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: ../.git/modules/x\n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry?.reason).not.toBe("Contains a nested Git repository");
      expect(entry).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("ignored files"),
      });
      expect(yield* fs.exists(worktree)).toBe(true);
    }),
  ),
);

it.live("keeps a worktree whose gitfile target exists only with its trailing space", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      yield* fs.makeDirectory(`${worktree}/dist/suite/git `, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: git \n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry).toMatchObject({ outcome: "kept", reason: "Contains a nested Git repository" });
    }),
  ),
);

it.live.each(["repository", "worktree"] as const)(
  "inspects a %s in a pnpm store excluded from reclaimed bytes",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-store-" });
        const nested = `${worktree}/node_modules/.pnpm/nested`;
        yield* command(
          repo,
          kind === "worktree"
            ? ["worktree", "add", "-b", "nested", nested]
            : ["clone", "--no-hardlinks", repo, nested],
        );
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
        );
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
      }),
    ),
);

describe.skipIf(!isDarwinHost)("automatic cleanup on macOS", () => {
  it.live.each(["checkout", "nested submodule"] as const)(
    "keeps a tracked resource fork in the %s",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          let lateWrite: { child: string; fork: string } | undefined;
          const fixture = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                git.execute(input).pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      if (input.operation !== "StorageCleanup.localChanges") return;
                      if (input.cwd !== lateWrite?.child) return;
                      const { fork } = lateWrite;
                      yield* Effect.promise(() => NodeFSP.writeFile(fork, "owner data"));
                      lateWrite = undefined;
                    }),
                  ),
                ),
            }),
          );
          const cwd = location === "checkout" ? fixture.worktree : fixture.child;
          const fork = `${cwd}/tracked.txt/..namedfork/rsrc`;
          lateWrite = { child: fixture.child, fork };
          yield* fixture.fs.writeFileString(`${fixture.worktree}/.env`, "keep while held");
          expect((yield* fixture.command(cwd, ["status", "--porcelain"])).stdout).toBe("");
          const report = yield* fixture.service.runNow;
          const entry = report.entries.find((item) => item.path === fixture.worktree);
          expect(entry?.outcome, entry?.reason).toBe("kept");
          expect(entry?.reason).toMatch(/tracked POSIX metadata/i);
          expect(yield* fixture.fs.readFileString(fork)).toBe("owner data");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/.env`)).toBe(
            "keep while held",
          );
        }),
      ),
  );
});

it.live("keeps an ignored repository inside a registered submodule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, submodule, command } = yield* submoduleCleanupFixture();
      const nested = `${submodule}/dist/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        `../${NodePath.basename(repo)}`,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const report = yield* service.runNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("keeps an ignored file that appears in a submodule while the removal is prepared", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let late: string | undefined;
      const { service, fs, worktree, child } = yield* submoduleCleanupFixture().pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            Effect.gen(function* () {
              const file = late;
              // The removal reads the submodule's index with this command.
              if (
                file !== undefined &&
                input.args.join(" ") === "ls-files --stage -z" &&
                NodePath.basename(input.cwd) === "child"
              ) {
                late = undefined;
                yield* Effect.promise(() => NodeFSP.writeFile(file, "only copy\n"));
              }
              return yield* git.execute(input);
            }),
        }),
      );
      const secret = `${child}/.env`;
      late = secret;

      const report = yield* service.runNow;

      expect(late).toBeUndefined();
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
      });
      expect(yield* fs.readFileString(secret)).toBe("only copy\n");
    }),
  ),
);

it.live("keeps a submodule with a Git folder of its own when a file appears in it", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* submoduleCleanupFixture();
      const { service, fs, worktree, child, command } = fixture;
      const admin = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const own = NodePath.join(child, ".git");
      yield* command(child, ["config", "--unset", "core.worktree"]);
      yield* fs.remove(own);
      yield* fs.rename(admin, own);
      const head = (yield* command(child, ["rev-parse", "HEAD"])).stdout;
      const late = NodePath.join(own, "late-file");
      fixture.writeDuringRemoval(late, () => NodeFSP.writeFile(late, "late\n"));

      const report = yield* service.runNow;

      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Files changed during removal (module/child/.git/late-file)",
      });
      expect((yield* command(child, ["rev-parse", "HEAD"])).stdout).toBe(head);
      expect(yield* fs.readFileString(late)).toBe("late\n");
    }),
  ),
);

it.live.each(["with", "without"] as const)(
  "keeps a file in the folder of a submodule that was never initialized, %s .gitmodules",
  (modules) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        if (modules === "with") {
          yield* fs.writeFileString(
            `${worktree}/.gitmodules`,
            '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
          );
          yield* command(worktree, ["add", ".gitmodules"]);
        }
        yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
        yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
        yield* fs.makeDirectory(`${worktree}/module`);
        yield* fs.writeFileString(`${worktree}/module/private.txt`, "only copy\n");

        const report = yield* service.runNow;

        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Has a file that is neither committed nor backed up (module/private.txt)",
        });
        expect(yield* fs.readFileString(`${worktree}/module/private.txt`)).toBe("only copy\n");
      }),
    ),
);

it.live("keeps edited, ignored and untracked files in nested submodules", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command } = yield* submoduleCleanupFixture();
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.runNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

      yield* fs.remove(`${child}/.env`);
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.runNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

it.live.each(["exclude rules", "configuration", "hook"] as const)(
  "keeps an old-form submodule whose embedded repository has local %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const legacy = `${worktree}/legacy`;
        yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
        yield* command(worktree, ["submodule", "add", repo, "legacy"]);
        yield* command(worktree, ["commit", "-am", "record legacy"]);
        expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
        const local =
          kind === "exclude rules"
            ? `${legacy}/.git/info/exclude`
            : kind === "hook"
              ? `${legacy}/.git/hooks/pre-commit`
              : `${legacy}/.git/config`;
        if (kind === "configuration") yield* command(legacy, ["config", "local.only", "keep me"]);
        else yield* fs.writeFileString(local, "# local\nlocal-only.txt\n");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("local"),
        });
        expect(yield* fs.exists(local)).toBe(true);
      }),
    ),
);

it.live("keeps submodules when stored repository metadata is malformed", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command } = yield* submoduleCleanupFixture();
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${childGit}/HEAD`, "not a ref\n");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "keep while the worktree stays\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("inspected") });
      expect(yield* fs.exists(worktree)).toBe(true);
      expect(yield* fs.readFileString(`${childGit}/HEAD`)).toBe("not a ref\n");
      expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe(
        "keep while the worktree stays\n",
      );
    }),
  ),
);

it.live("preserves late tracked edits when submodules were never initialized", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture();
      const { service, fs, worktree, command } = fixture;
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      yield* fs.writeFileString(
        `${worktree}/.gitmodules`,
        '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
      );
      yield* command(worktree, ["add", ".gitmodules"]);
      yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
      yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
      yield* fs.makeDirectory(`${worktree}/module`);
      const tracked = NodePath.join(worktree, "tracked.txt");
      fixture.writeDuringRemoval(tracked, () => NodeFSP.writeFile(tracked, "late edit\n"));
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Files changed during removal (tracked.txt)",
      });
      expect(yield* fs.readDirectory(`${worktree}/module`)).toEqual([]);
      expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
    }),
  ),
);
