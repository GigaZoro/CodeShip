// @effect-diagnostics nodeBuiltinImport:off - these fixtures observe native filesystem paths or Node child process behavior directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { VcsRef, VcsListRefsResult } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { defaultWorktreeStrategy } from "./defaultWorktreeStrategy.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  layerTest,
  makeDriverReleasingLock,
  makeFailedGitHandle,
  makeFailedHandle,
  makeUnreadableConfigHandle,
  makeTmpDir,
  writeHookDyingLikeGit,
  writeTextFile,
  writeTrace,
  git,
  initRepoWithCommit,
  gitWithStdin,
  makeSuccessfulHandle,
  unreadableConfigMessage,
  gitHasMonitor,
  collectWarnings,
} from "./GitVcsDriverCore.testkit.ts";

const decodeVcsRef = Schema.decodeUnknownSync(VcsRef);
const decodeVcsListRefsResult = Schema.decodeUnknownSync(VcsListRefsResult);

it.layer(layerTest)("Git references and remote configuration", (it) => {
  it.effect("lists root and upstream metadata and optionally includes matching remote refs", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      yield* git(cwd, ["remote", "add", "team/upstream", remote]);
      yield* git(cwd, ["push", "team/upstream", "HEAD:refs/heads/feature/a"]);
      yield* git(cwd, ["branch", "--track", "feature/a", "team/upstream/feature/a"]);
      yield* git(cwd, ["branch", "--no-track", "local-only"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const deduplicated = yield* driver.listRefs({ cwd });
      assert.equal(
        deduplicated.refs.some((ref) => ref.name === `origin/${initialBranch}`),
        false,
      );

      const worktreePath = yield* makeTmpDir("git-vcs-driver-worktree-");
      yield* git(cwd, ["worktree", "add", worktreePath, "feature/a"]);
      yield* writeTextFile(worktreePath, "packages/app/file.txt", "nested project\n");
      const pathService = yield* Path.Path;
      const nestedCwd = pathService.join(worktreePath, "packages", "app");
      const complete = yield* driver.listRefs({
        cwd: nestedCwd,
        includeMatchingRemoteRefs: true,
      });
      const untracked = complete.refs.find((ref) => ref.name === "local-only");
      assert.ok(untracked);
      assert.equal("upstreamRef" in untracked, false);
      assert.deepEqual(decodeVcsRef(untracked), untracked);
      assert.equal(
        complete.refs.some((ref) => ref.name === initialBranch),
        true,
      );
      assert.equal(
        complete.refs.some((ref) => ref.name === `origin/${initialBranch}`),
        true,
      );

      const remoteOnly = yield* driver.listRefs({
        cwd,
        includeMatchingRemoteRefs: true,
        refKind: "remote",
        limit: 1,
      });
      assert.equal(remoteOnly.refs.length, 1);
      assert.equal(remoteOnly.refs[0]?.name, `origin/${initialBranch}`);
      assert.equal(remoteOnly.refs[0]?.isRemote, true);

      const tracked = complete.refs.find((ref) => ref.name === "feature/a");
      assert.ok(tracked);
      assert.deepEqual(decodeVcsRef(tracked), {
        ...tracked,
        upstreamRef: "refs/remotes/team/upstream/feature/a",
      });
      const aliasCwd = pathService.join(cwd, "worktree-alias");
      NodeFS.symlinkSync(worktreePath, aliasCwd, "junction");
      const aliased = yield* driver.listRefs({ cwd: aliasCwd });
      const expected = [
        { ...complete, isAtRepositoryRoot: false },
        { ...aliased, isAtRepositoryRoot: true },
      ];
      assert.deepEqual([complete, aliased], expected);
      assert.deepEqual(
        [decodeVcsListRefsResult(complete), decodeVcsListRefsResult(aliased)],
        expected,
      );
    }),
  );

  it.effect("marks the origin default ref as default when no local copy exists", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      yield* git(cwd, ["remote", "set-head", "origin", initialBranch]);
      yield* git(cwd, ["checkout", "-b", "feature/only-local"]);
      yield* git(cwd, ["branch", "-D", initialBranch]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const refs = yield* driver.listRefs({ cwd });
      const remoteDefault = refs.refs.find((ref) => ref.name === `origin/${initialBranch}`);
      assert.equal(remoteDefault?.isRemote, true);
      assert.equal(remoteDefault?.isDefault, true);
    }),
  );

  it.effect("preserves exact custom names and refuses collisions without a suffix", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.createRef({ cwd, refName: "Julius/ABC-123" });
      const failed = yield* driver
        .renameBranch({
          cwd,
          oldBranch: initialBranch,
          newBranch: "Julius/ABC-123",
          exactName: true,
        })
        .pipe(Effect.exit);
      assert.equal(failed._tag, "Failure");
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      const renamed = yield* driver.renameBranch({
        cwd,
        oldBranch: initialBranch,
        newBranch: "Julius/ABC-124.v2",
        exactName: true,
      });
      assert.equal(renamed.branch, "Julius/ABC-124.v2");
    }),
  );

  it.effect.each(["t3", "T3"])("flattens a generated name when parent %s blocks it", (parent) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      // A local `t3` branch is why launches start on the flat `t3-<hex>` temporary branch.
      yield* git(cwd, ["branch", parent]);
      yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
      yield* git(cwd, ["branch", "t3-fix-login"]);

      const renamed = yield* driver.renameBranch({
        cwd,
        oldBranch: "t3-abcd1234",
        newBranch: "t3/fix-login",
      });

      assert.equal(renamed.branch, "t3-fix-login-1");
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
    }),
  );

  it.effect.each(["t3-fix-login/child", "T3-Fix-Login/child", "T3-FIX-LOGIN"])(
    "skips a flattened name blocked by %s",
    (occupied) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "t3"]);
        yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
        yield* git(cwd, ["branch", occupied]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3-abcd1234",
          newBranch: "t3/fix-login",
        });

        assert.equal(renamed.branch, "t3-fix-login-1");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
      }),
  );

  it.effect(
    "skips branch names listed in avoidBranches case-insensitively without flattening",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3-abcd1234",
          newBranch: "cs/autopilot-run",
          avoidBranches: ["cs/autopilot-run", "CS/Autopilot-Run-1"],
        });

        assert.equal(renamed.branch, "cs/autopilot-run-2");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "cs/autopilot-run-2");

        const exact = yield* driver.renameBranch({
          cwd,
          oldBranch: "cs/autopilot-run-2",
          newBranch: "cs/autopilot-run",
          exactName: true,
          avoidBranches: ["cs/autopilot-run"],
        });
        assert.equal(exact.branch, "cs/autopilot-run");
      }),
  );

  it.effect.each([
    { reserved: "TOPIC", expected: "topic-child-1" },
    { reserved: "Topic/Child/next", expected: "topic/child-1" },
    { reserved: "topic/sibling", expected: "topic/child" },
  ])("honors the reserved branch hierarchy for $reserved", ({ reserved, expected }) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.renameBranch({
        cwd,
        oldBranch: initialBranch,
        newBranch: "topic/child",
        avoidBranches: [reserved, "TOPIC-child/held"],
      });
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), expected);
    }),
  );

  it.effect("refuses exhausted automatic suffixes without changing existing branches", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const oid = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* gitWithStdin(
        cwd,
        ["update-ref", "--stdin"],
        Array.from(
          { length: 101 },
          (_, index) => `create refs/heads/${index === 0 ? "topic" : `topic-${index}`} ${oid}\n`,
        ).join(""),
      );
      const result = yield* driver
        .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result))
        assert.include(result.failure.detail, "Could not find an available branch name");
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      assert.equal((yield* driver.listLocalBranchNames(cwd)).length, 102);
    }),
  );

  it.effect.each(["rename", "createWorktree"] as const)(
    "preserves a concurrent creator's branch when %s loses the atomic ref operation",
    (operation) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const expected = yield* git(cwd, ["commit-tree", "HEAD^{tree}", "-m", "concurrent winner"]);
        const original = yield* GitVcsDriver.GitVcsDriver;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let claimed = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !claimed &&
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "branch" &&
              command.args.includes(operation === "rename" ? "-m" : "--no-track")
            ) {
              claimed = true;
              yield* original
                .execute({
                  cwd,
                  operation: "test.concurrentCreator",
                  args: ["update-ref", "refs/heads/topic", expected, ""],
                })
                .pipe(Effect.orDie);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const result = yield* (
          operation === "rename"
            ? driver
                .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
                .pipe(Effect.asVoid)
            : driver
                .createWorktree({
                  cwd,
                  refName: initialBranch,
                  newRefName: "topic",
                  path: NodePath.join(cwd, "checkout"),
                })
                .pipe(Effect.asVoid)
        ).pipe(Effect.result);
        assert.isTrue(claimed);
        assert.isTrue(Result.isFailure(result));
        assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/topic"]), expected);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
  );

  it.effect.each(["untracked", "other-remote"] as const)(
    "refuses a remote switch that collides with a local branch (%s)",
    (tracking) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "upstream", remote]);
        yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/feature"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "--no-track", "-b", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Local work"]);
        if (tracking === "other-remote") {
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["branch", "--set-upstream-to=origin/feature", "feature"]);
        }
        const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
        const upstream = yield* git(cwd, [
          "for-each-ref",
          "--format=%(upstream)",
          "refs/heads/feature",
        ]);
        yield* git(cwd, ["checkout", initialBranch]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "README.md", "Uncommitted work\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const result = yield* driver
          .switchRef({ cwd, refName: "upstream/feature" })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(yield* git(cwd, ["rev-parse", "feature"]), featureHead);
        assert.equal(
          yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature"]),
          upstream,
        );
        assert.equal(
          yield* (yield* FileSystem.FileSystem).readFileString(
            (yield* Path.Path).join(cwd, "README.md"),
          ),
          "Uncommitted work\n",
        );
        // Selecting the existing local branch remains an explicit, attached checkout.
        assert.equal((yield* driver.switchRef({ cwd, refName: "feature" })).refName, "feature");
        assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/feature");
      }),
  );

  it.effect("rejects a missing branch without restoring a matching dirty file", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "obsolete-branch", "original\n");
      yield* git(cwd, ["add", "obsolete-branch"]);
      yield* git(cwd, ["commit", "-m", "tracked file"]);
      yield* git(cwd, ["branch", "obsolete-branch"]);
      yield* git(cwd, ["branch", "-D", "obsolete-branch"]);
      yield* writeTextFile(cwd, "obsolete-branch", "uncommitted work\n");

      const result = yield* driver
        .switchRef({ cwd, refName: "obsolete-branch" })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      assert.equal(
        yield* fileSystem.readFileString(path.join(cwd, "obsolete-branch")),
        "uncommitted work\n",
      );
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
    }),
  );

  it.effect("treats ref names that look like options as ref names", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature", "HEAD:refs/heads/-M"]);
      // Git refuses such branch names, but update-ref writes them, here tracking origin/feature.
      yield* git(cwd, ["update-ref", "refs/heads/-f", "HEAD"]);
      yield* git(cwd, ["config", "branch.-f.remote", "origin"]);
      yield* git(cwd, ["config", "branch.-f.merge", "refs/heads/feature"]);
      yield* git(cwd, ["branch", "keep"]);
      yield* writeTextFile(cwd, "README.md", "uncommitted work\n");
      const branches = yield* driver.listLocalBranchNames(cwd);
      const worktrees = yield* makeTmpDir("git-worktrees-");

      yield* driver.switchRef({ cwd, refName: "-f" }).pipe(Effect.flip);
      yield* driver.switchRef({ cwd, refName: "origin/feature" }).pipe(Effect.flip);
      yield* driver.createRef({ cwd, refName: "--list" }).pipe(Effect.flip);
      for (const [refName, newRefName] of [
        ["--detach", undefined],
        ["-M", undefined],
        ["-M", "renamed"],
        ["-D", "keep"],
        ["keep", "-M"],
        ["keep", "-D"],
      ] as const) {
        yield* driver
          .createWorktree({
            cwd,
            path: pathService.join(worktrees, "wt"),
            refName,
            ...(newRefName ? { newRefName } : {}),
          })
          .pipe(Effect.flip);
      }

      assert.equal(
        yield* fileSystem.readFileString(pathService.join(cwd, "README.md")),
        "uncommitted work\n",
      );
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      assert.deepEqual(yield* driver.listLocalBranchNames(cwd), branches);
      assert.isFalse(yield* fileSystem.exists(pathService.join(worktrees, "wt")));

      yield* git(cwd, ["checkout", "-q", "keep"]);
      yield* git(cwd, ["checkout", "-q", initialBranch]);
      assert.equal((yield* driver.switchRef({ cwd, refName: "-" })).refName, "keep");
      const previous = yield* driver.createWorktree({
        cwd,
        path: pathService.join(worktrees, "previous"),
        refName: "-",
      });
      assert.equal(yield* git(previous.worktree.path, ["branch", "--show-current"]), initialBranch);
      const fromPrevious = yield* driver.createWorktree({
        cwd,
        path: pathService.join(worktrees, "from-previous"),
        refName: "-",
        newRefName: "from-previous",
      });
      assert.equal(
        yield* git(fromPrevious.worktree.path, ["rev-parse", "HEAD"]),
        yield* git(cwd, ["rev-parse", initialBranch]),
      );
    }),
  );

  it.effect.each([
    {
      configuration: "ordinary",
      fetchRefspecs: ["+refs/heads/*:refs/remotes/origin/*"],
      addsMapping: false,
    },
    {
      configuration: "restricted",
      fetchRefspecs: [
        "+refs/heads/main:refs/remotes/origin/main",
        "+refs/heads/team/*:refs/remotes/origin/team/*",
        "+refs/heads/release/release-*:refs/remotes/origin/release/release-*",
      ],
      addsMapping: true,
    },
  ])(
    "sets a fetched branch's upstream with $configuration fetch configuration",
    ({ fetchRefspecs, addsMapping }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
        for (const refspec of fetchRefspecs) {
          yield* git(cwd, ["config", "--add", "remote.origin.fetch", refspec]);
        }
        const remoteBranch = "feature/example-change";
        const branch = "review/example-change";
        const mapping = `+refs/heads/${remoteBranch}*:refs/remotes/origin/${remoteBranch}*`;
        yield* git(cwd, [
          "push",
          remote,
          "HEAD:refs/heads/main",
          `HEAD:refs/heads/${remoteBranch}`,
        ]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName: "origin", remoteBranch });
        yield* git(cwd, ["checkout", "--no-track", "-b", branch, `origin/${remoteBranch}`]);

        const input = { cwd, branch, remoteName: "origin", remoteBranch };
        yield* driver.setBranchUpstream(input);
        yield* driver.setBranchUpstream(input);

        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]),
          `origin/${remoteBranch}`,
        );
        assert.equal(yield* git(cwd, ["config", `branch.${branch}.remote`]), "origin");
        assert.equal(
          yield* git(cwd, ["config", `branch.${branch}.merge`]),
          `refs/heads/${remoteBranch}`,
        );
        assert.deepEqual(
          (yield* git(cwd, ["config", "--get-all", "remote.origin.fetch"])).split("\n"),
          addsMapping ? [...fetchRefspecs, mapping] : fetchRefspecs,
        );
        // A merged PR's head is deleted; later fetches of the remote must keep working.
        yield* git(remote, ["--git-dir", remote, "branch", "-D", remoteBranch]);
        yield* git(cwd, ["fetch", "origin"]);
      }),
  );

  it.effect.each(["ordinary", "restricted"] as const)(
    "retries upstream configuration with a config lock and %s fetch mappings",
    (configuration) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
        if (configuration === "restricted") {
          yield* git(cwd, [
            "config",
            "remote.origin.fetch",
            `+refs/heads/${initialBranch}:refs/remotes/origin/${initialBranch}`,
          ]);
        }
        yield* git(cwd, ["branch", "review/pr-head"]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/pr-head", "HEAD"]);
        const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
        yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          configuration === "restricted"
            ? (args) => args[0] === "config" && args[1] === "--add"
            : (args) => args.includes("--set-upstream-to"),
          lockPath,
        );

        yield* driver.setBranchUpstream({
          cwd,
          branch: "review/pr-head",
          remoteName: "origin",
          remoteBranch: "pr-head",
        });

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
          "origin/pr-head",
        );
      }),
  );

  it.effect("ensureRemote reuses a partial clone remote and avoids its name", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);
      yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const reused = yield* driver.ensureRemote({
        cwd,
        preferredName: "origin",
        url: "git@github.com:pingdotgg/t3code.git",
      });
      assert.equal(reused, "origin");
      const added = yield* driver.ensureRemote({
        cwd,
        preferredName: "origin",
        url: "https://github.com/another-owner/t3code.git",
      });
      assert.equal(added, "origin-1");
    }),
  );

  it.effect.each(["\n", "\r\n"])(
    "ensureRemote preserves spaces in fetch URLs and reserves their names (%j)",
    (lineEnding) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fetchUrl = " ../team repos/shared (fetch) [blob:none].git ";
        const pushUrl = "../team repos/push (push).git";
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", fetchUrl]);
        yield* git(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
        yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
        yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
        const liveDriver = yield* GitVcsDriver.GitVcsDriver;
        const listing = yield* liveDriver.execute({
          cwd,
          args: ["remote", "-v"],
          operation: "test",
        });
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          command.args[0] === "remote" &&
          command.args[1] === "-v"
            ? Effect.succeed(makeSuccessfulHandle(listing.stdout.replace(/\r?\n/g, lineEnding)))
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        assert.equal(
          yield* driver.ensureRemote({ cwd, preferredName: "origin", url: fetchUrl }),
          "origin",
        );
        assert.equal(
          yield* driver.ensureRemote({ cwd, preferredName: "origin", url: pushUrl }),
          "origin-1",
        );
        const fetch = yield* liveDriver.execute({
          cwd,
          args: ["config", "--get", "remote.origin.url"],
          operation: "test",
        });
        const push = yield* liveDriver.execute({
          cwd,
          args: ["config", "--get", "remote.origin.pushurl"],
          operation: "test",
        });
        assert.equal(fetch.stdout, `${fetchUrl}\n`);
        assert.equal(push.stdout, `${pushUrl}\n`);
        assert.equal(yield* git(cwd, ["config", "--get", "remote.origin-1.url"]), pushUrl);
      }),
  );

  it.effect("ensureRemote returns the remote a parallel call added for the same URL", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* git(cwd, ["init"]);
      // Hold the first add until both calls have listed remotes, so both decide to add.
      let listings = 0;
      const bothListed = yield* Deferred.make<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          if (args[0] === "remote" && args[1] === "-v") {
            listings += 1;
            if (listings === 2) yield* Deferred.succeed(bothListed, undefined);
          }
          if (args[0] === "remote" && args[1] === "add") yield* Deferred.await(bothListed);
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const input = { cwd, preferredName: "fork", url: "https://github.com/fork/t3code.git" };

      const names = yield* Effect.all([driver.ensureRemote(input), driver.ensureRemote(input)], {
        concurrency: "unbounded",
      });

      assert.deepEqual(names, ["fork", "fork"]);
    }),
  );

  it.effect("retries a config write while another process holds the config lock", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const lockPath = path.join(cwd, ".git", "config.lock");
      yield* fileSystem.writeFileString(lockPath, "");
      const { driver, failures } = yield* makeDriverReleasingLock(
        (args) => args[1] === "t3.test",
        lockPath,
      );

      yield* driver.writeConfigValue({ cwd, key: "t3.test", value: "written" });

      assert.equal(yield* Ref.get(failures), 1);
      assert.equal(yield* git(cwd, ["config", "t3.test"]), "written");
    }),
  );

  it.effect.each([
    { name: "a failing command", allowNonZeroExit: false, printed: "" },
    { name: "a command whose exit code the caller reads", allowNonZeroExit: true, printed: "" },
    {
      name: "a command that had listed the user's own config and then",
      allowNonZeroExit: false,
      printed: "user.name\nMe\0",
    },
  ])("repeats $name that died reading a config another git was replacing", (testCase) =>
    Effect.gen(function* () {
      const { allowNonZeroExit, printed } = testCase;
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["config", "t3.test", "present"]);
      const attempts = yield* Ref.make(0);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        ChildProcess.isStandardCommand(command) && command.args.includes("t3.test")
          ? Ref.updateAndGet(attempts, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Effect.succeed(
                      ChildProcessSpawner.makeHandle({
                        ...makeUnreadableConfigHandle(),
                        stdout: Stream.encodeText(Stream.make(printed)),
                      }),
                    )
                  : delegate.spawn(command),
              ),
            )
          : delegate.spawn(command),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );

      const result = yield* driver.execute({
        operation: "test.readConfig",
        cwd,
        args: ["config", "--get", "t3.test"],
        allowNonZeroExit,
      });

      assert.equal(result.stdout.trim(), "present");
      assert.equal(yield* Ref.get(attempts), 2);
    }),
  );

  // What Git's trace says about a program it starts, by a word for that program.
  const tracedPrograms: Record<string, object> = {
    git: { child_class: "?", use_shell: false, argv: ["git", "fetch"] },
    submodule: { child_class: "dashed", use_shell: false, argv: ["git-submodule", "update"] },
    https: { child_class: "dashed", use_shell: false, argv: ["git-remote-https", "origin"] },
    "someone-else's-remote-helper": {
      child_class: "dashed",
      use_shell: false,
      argv: ["git-remote-s3", "origin"],
    },
    ssh: {
      child_class: "transport/ssh",
      use_shell: false,
      argv: ["ssh", "host", "git-upload-pack"],
    },
    "git-as-ssh": { child_class: "transport/ssh", use_shell: false, argv: ["git", "host"] },
    "remote-ext": {
      child_class: "remote-ext",
      use_shell: false,
      argv: ["git", "remote-ext", "origin", "git receive-pack copy"],
    },
    "a-class-of-a-later-git": { child_class: "new", use_shell: false, argv: ["git", "fetch"] },
    "upload-pack": { child_class: "transport/file", use_shell: true, argv: ["my-upload-pack"] },
    helper: { child_class: "?", use_shell: true, argv: ["credential-helper get"] },
    askpass: { child_class: "?", use_shell: false, argv: ["/bin/askpass", "Username"] },
    hook: { child_class: "hook", use_shell: false, argv: [".git/hooks/post-merge"] },
    monitor: { child_class: "?", use_shell: true, argv: [".git/hooks/monitor", "2", "token"] },
    filter: { child_class: "?", use_shell: true, argv: ["git show HEAD:large get"] },
    process: { child_class: "subprocess", use_shell: true, argv: ["git-lfs filter-process"] },
    "git-hook": { child_class: "hook", use_shell: false, argv: ["git", "gc"] },
    "git-in-a-shell": { child_class: "?", use_shell: true, argv: ["git"] },
  };
  const emptyAtexit = '{"event":"atexit","sid":"own","child_class":""}\n';
  /** A Git that died reading its config, after it warned about these files. */
  const makeUnreadableFilesHandle = (...files: ReadonlyArray<string>) =>
    makeFailedGitHandle(
      [
        ...files.map((file) => `warning: unable to access '${file}': Permission denied`),
        `${unreadableConfigMessage}\n`,
      ].join("\n"),
    );
  it.effect.each([
    [
      "repeats a status that died reading the config",
      "status --porcelain",
      makeUnreadableFilesHandle(".git/config"),
      2,
    ],
    // Git 2.50 opens a submodule in the status itself, after it ran the user's filters.
    [
      "does not repeat a status that died reading the config of a submodule",
      "status --porcelain",
      makeUnreadableFilesHandle("/repo/nested/.git/config", "/repo/nested/.git/config"),
      1,
    ],
    [
      "does not repeat a status that died reading the config of a submodule after its own",
      "status --porcelain",
      makeUnreadableFilesHandle(".git/config", "/repo/.git/modules/nested/config"),
      1,
    ],
    [
      "does not repeat a status that died reading the user's config, which a submodule reads again",
      "status --porcelain",
      makeUnreadableFilesHandle("/home/user/.gitconfig"),
      1,
    ],
    [
      "does not repeat a status that does not say which config it could not read",
      "status --porcelain",
      makeUnreadableConfigHandle(),
      1,
    ],
    [
      "repeats the status of a checkout that died reading the config",
      "status --porcelain=2 --branch -z --untracked-files=all --no-ahead-behind --ignore-submodules=none",
      makeUnreadableFilesHandle(".git/config"),
      2,
    ],
    [
      "repeats a status with the ignored files that died reading the config",
      "status --porcelain=v1 -z --ignored=matching --untracked-files=no --no-renames",
      makeUnreadableFilesHandle(".git/config"),
      2,
    ],
    [
      "does not repeat a rev-parse that found nothing after a monitor printed the same",
      "rev-parse",
      makeFailedHandle(`${unreadableConfigMessage}\n`),
      1,
    ],
    [
      "does not repeat a status whose trace holds a program",
      "status --porcelain",
      makeUnreadableConfigHandle(),
      1,
      ["child_start own monitor", "atexit own"],
      { onHookStarted: () => Effect.void },
    ],
    [
      "does not repeat a status whose trace cannot be read",
      "status --porcelain",
      makeUnreadableConfigHandle(),
      1,
      "unreadable",
      { onHookStarted: () => Effect.void },
    ],
    [
      "does not repeat a push whose server refused it with the same words",
      "push",
      makeFailedHandle(
        ` ! [remote rejected] main -> main (${unreadableConfigMessage.slice("fatal: ".length)})\n`,
      ),
      1,
      ["child_start own git", "atexit own/nested", "atexit own"],
    ],
    [
      "does not repeat a push whose server could not unpack it, in the same words",
      "push",
      makeFailedHandle(
        `error: remote unpack failed: ${unreadableConfigMessage.slice("fatal: ".length)}\n`,
      ),
      1,
      ["child_start own git", "atexit own/nested", "atexit own"],
    ],
    [
      "does not repeat a restore that left no trace to tell its hook's death from Git's",
      "restore",
      makeUnreadableConfigHandle(),
      1,
    ],
    [
      "does not repeat a restore whose trace cannot be read",
      "restore",
      makeUnreadableConfigHandle(),
      1,
      "unreadable",
    ],
    [
      "does not repeat a restore for whose trace no file can be made",
      "restore",
      makeUnreadableConfigHandle(),
      1,
      "refused",
    ],
    [
      "repeats a restore whose whole trace holds no hook",
      "restore",
      makeUnreadableConfigHandle(),
      2,
      ["start own", "start own/nested", "atexit own/nested", "atexit own"],
    ],
    [
      "does not repeat a restore whose own last event is missing",
      "restore",
      makeUnreadableConfigHandle(),
      1,
      ["start own/nested", "atexit own/nested"],
    ],
    [
      "does not repeat a restore that started a Git whose last event is missing",
      "restore",
      makeUnreadableConfigHandle(),
      1,
      ["start own", "start own/nested", "atexit own"],
    ],
    [
      "does not repeat a restore with an event nobody can read",
      "restore",
      makeUnreadableConfigHandle(),
      1,
      ["start own", "", "atexit own"],
    ],
    [
      "does not repeat a restore whose trace is too long to read the hook at its start",
      "restore",
      makeUnreadableConfigHandle(),
      1,
      ["child_start own hook", `atexit own ${"x".repeat(1024 * 1024 - emptyAtexit.length)}`],
    ],
    // A pull ends with an exit code of its own when the Git it started died.
    [
      "repeats a pull whose fetch died reading the config",
      "pull",
      makeFailedHandle(`${unreadableConfigMessage}\n`),
      2,
      ["start own", "child_start own git", "atexit own/nested", "atexit own"],
    ],
    [
      "repeats a submodule update that had started only programs of Git's own",
      "submodule",
      makeFailedHandle(`error: could not fetch\n${unreadableConfigMessage}\n`),
      2,
      ["child_start own submodule", "atexit own/nested", "atexit own"],
    ],
    ...["hook", "monitor", "filter", "process", "git-hook", "git-in-a-shell"]
      .concat("ssh", "https", "upload-pack", "helper", "askpass")
      .concat("someone-else's-remote-helper", "git-as-ssh", "remote-ext", "a-class-of-a-later-git")
      .map(
        (program) =>
          [
            `does not repeat a pull that also ran a program that is not Git's: ${program}`,
            "pull",
            makeFailedHandle(`${unreadableConfigMessage}\n`),
            1,
            [
              "cmd_name own/nested remote-curl",
              `child_start own/nested ${program}`,
              "atexit own/nested",
              "atexit own",
            ],
          ] as const,
      ),
    [
      "does not repeat an alias for a stash, which would save twice",
      "mine",
      makeUnreadableConfigHandle(),
      1,
      ["cmd_name own/nested stash", "atexit own/nested", "atexit own"],
    ],
  ] as ReadonlyArray<
    readonly [
      name: string,
      subcommand: string,
      failed: ChildProcessSpawner.ChildProcessHandle,
      attempts: number,
      trace?: ReadonlyArray<string> | "unreadable" | "refused",
      progress?: GitVcsDriver.ExecuteGitProgress,
    ]
  >)("%s", ([, subcommand, failed, attempts, trace, progress]) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const spawned = yield* Ref.make(0);
      const fileSystem = yield* FileSystem.FileSystem;
      const noFile = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "makeTempFileScoped",
      });
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        ChildProcess.isStandardCommand(command) &&
        command.args.includes("t3.test") &&
        // Asks which config is the repository's own, before a status starts again.
        !command.args.includes("--git-common-dir")
          ? Ref.updateAndGet(spawned, (count) => count + 1).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (trace === undefined || trace === "refused") return;
                  if (trace === "unreadable")
                    return NodeFS.rmSync(`${command.options.env?.GIT_TRACE2_EVENT}`);
                  const events = trace.map((line) => {
                    const [event, sid, detail = ""] = line.split(" ");
                    if (sid === undefined) return "{";
                    if (event === "cmd_name") return JSON.stringify({ event, sid, name: detail });
                    const program = tracedPrograms[detail] ?? { child_class: detail };
                    return JSON.stringify({ event, sid, ...program });
                  });
                  writeTrace(command, `${events.join("\n")}\n`);
                }),
              ),
              Effect.map((count) => (count === 1 ? failed : makeSuccessfulHandle(""))),
            )
          : delegate.spawn(command),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          ...(trace === "refused" ? { makeTempFileScoped: () => Effect.fail(noFile) } : {}),
        }),
        Effect.provide(layerServerConfig),
      );

      yield* driver
        .execute({
          operation: "test.command",
          cwd,
          args: ["-c", "t3.test", ...subcommand.split(" ")],
          ...(progress === undefined ? {} : { progress }),
        })
        .pipe(Effect.ignore);

      assert.equal(yield* Ref.get(spawned), attempts);
    }),
  );

  /** A driver over real Git that counts the starts of one command, and what each start finds. */
  const countStarts = (args: ReadonlyArray<string>, afterFailure: () => void = () => {}) =>
    Effect.gen(function* () {
      let starts = 0;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.args.join(" ") !== args.join(" "))
          return delegate.spawn(command);
        starts += 1;
        return Effect.map(delegate.spawn(command), (handle) =>
          ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: Effect.tap(handle.exitCode, (exitCode) =>
              exitCode === 0 ? Effect.void : Effect.sync(afterFailure),
            ),
          }),
        );
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      return { driver, starts: () => starts };
    });

  // Git ends all but the last three with the exit code of what it ran and prints nothing itself. To
  // those three it adds words of its own, on the last line of the hook if that was left open.
  it.effect.each([
    ["git hook run", "post-checkout", ["hook", "run", "post-checkout"]],
    ["a checkout of one file", "post-checkout", ["checkout", "--", "README.md"]],
    ["git restore", "post-checkout", ["restore", "README.md"]],
    ["a quiet clone", "post-checkout", ["clone", "--quiet", ".", "copy"]],
    ["a quiet worktree add", "post-checkout", ["worktree", "add", "--quiet", "--detach", "copy"]],
    ["an alias", "post-checkout", ["-c", "alias.mine=hook run post-checkout", "mine"]],
    ["an alias for a program", "program", ["-c", "alias.mine=!'HOOKS/program'", "mine"]],
    ["a search opened in a pager", "program", ["grep", "-O'HOOKS/program'", "-e", "."]],
    [
      "a command in each repository",
      "post-checkout",
      ["-c", "t3.repos=.", "for-each-repo", "--config=t3.repos", "hook", "run", "post-checkout"],
    ],
    ["a commit", "reference-transaction", ["commit", "--allow-empty", "-m", "more"]],
    ["a new branch with an open line", "reference-transaction", ["branch", "copy"], "%s"],
    ["a tag with an open warning", "reference-transaction", ["tag", "copy"], "%s\\nwarning: "],
  ] as ReadonlyArray<
    readonly [name: string, hook: string, command: ReadonlyArray<string>, print?: string]
  >)("does not repeat %s that ran a program which died reading the config", (testCase) =>
    Effect.gen(function* () {
      const [, hook, command, print = "%s\\n"] = testCase;
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const hooks = yield* makeTmpDir("git-hooks-");
      const ran = NodePath.join(hooks, "ran");
      NodeFS.writeFileSync(
        NodePath.join(hooks, hook),
        `#!/bin/sh\n: > '${ran}'\nprintf '${print}' '${unreadableConfigMessage}' >&2\nexit 128\n`,
        { mode: 0o755 },
      );
      const args = ["-c", `core.hooksPath=${hooks}`, ...command].map((arg) =>
        arg.replace("HOOKS", hooks.replaceAll("\\", "/")),
      );
      const { driver, starts } = yield* countStarts(args);

      const failed = yield* driver.execute({ operation: "test.hook", cwd, args }).pipe(Effect.flip);

      assert.equal(failed.exitCode, 128);
      assert.isTrue(NodeFS.existsSync(ran));
      assert.equal(starts(), 1);
    }),
  );

  it.effect(
    "does not repeat a command whose output ends at its limit, before Git's own words",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const hooks = yield* makeTmpDir("git-hooks-");
        writeHookDyingLikeGit(NodePath.join(hooks, "reference-transaction"));
        const args = ["-c", `core.hooksPath=${hooks}`, "branch", "copy"];
        const { driver, starts } = yield* countStarts(args);

        const maxOutputBytes = `${unreadableConfigMessage}\n`.length;
        yield* driver
          .execute({
            operation: "test.branch",
            cwd,
            args,
            maxOutputBytes,
            appendTruncationMarker: true,
          })
          .pipe(Effect.flip);

        assert.equal(starts(), 1);
      }),
  );

  it.effect.each([
    ["", {}],
    [
      ", with output that ends at its limit",
      { maxOutputBytes: `${unreadableConfigMessage}\n`.length, appendTruncationMarker: true },
    ],
  ] as const)(
    "does not repeat a status that ran a filter which died reading the config%s",
    ([, limit]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const scripts = yield* makeTmpDir("git-hooks-");
        const filter = NodePath.join(scripts, "filter").replaceAll("\\", "/");
        writeHookDyingLikeGit(filter);
        yield* writeTextFile(cwd, ".gitattributes", "README.md filter=mine\n");
        yield* git(cwd, ["config", "filter.mine.clean", `'${filter}'`]);
        yield* git(cwd, ["config", "filter.mine.required", "true"]);
        // With another date than the index has, Git reads the file again, through the filter.
        NodeFS.utimesSync(NodePath.join(cwd, "README.md"), 1, 1);
        const args = ["status", "--porcelain"];
        const { driver, starts } = yield* countStarts(args);

        const failed = yield* driver
          .execute({ operation: "test.status", cwd, args, ...limit })
          .pipe(Effect.flip);

        assert.equal(failed.exitCode, 128);
        assert.equal(failed.reason, "config_unreadable");
        assert.equal(starts(), 1);
      }),
  );

  // Git cannot open a folder as its config, and dies as it does when the file is being replaced.
  it.effect.each([
    ["the main checkout", "main", "main/.git"],
    ["a folder of the main checkout", "main/folder", "main/.git"],
    ["a linked worktree", "linked", "main/.git/worktrees/linked"],
    ["a folder of a linked worktree", "linked/folder", "main/.git/worktrees/linked"],
    ["a checkout whose repository is elsewhere", "apart", "repository"],
  ] as const)("repeats a status in %s that died reading the config", ([, folder, gitDir]) =>
    Effect.gen(function* () {
      const root = yield* makeTmpDir();
      const main = NodePath.join(root, "main");
      NodeFS.mkdirSync(main);
      yield* initRepoWithCommit(main);
      yield* git(main, ["worktree", "add", "--quiet", "--detach", "../linked"]);
      yield* git(root, ["init", "--quiet", "--separate-git-dir=repository", "apart"]);
      const cwd = NodePath.join(root, folder);
      NodeFS.mkdirSync(cwd, { recursive: true });
      // As `git sparse-checkout` does.
      yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);
      yield* git(cwd, ["config", "--worktree", "core.sparseCheckout", "false"]);
      const args = ["status", "--porcelain"];
      for (const file of [
        folder === "apart" ? "repository/config" : "main/.git/config",
        `${gitDir}/config.worktree`,
      ]) {
        const config = NodePath.join(root, file);
        NodeFS.renameSync(config, `${config}.saved`);
        NodeFS.mkdirSync(config);
        const { driver, starts } = yield* countStarts(args, () => {
          NodeFS.rmdirSync(config);
          NodeFS.renameSync(`${config}.saved`, config);
        });

        const result = yield* driver.execute({
          operation: "test.status",
          cwd,
          args,
          allowNonZeroExit: true,
        });

        assert.equal(result.exitCode, 0, file);
        assert.equal(starts(), 2, file);
      }
    }),
  );

  it.effect("asks once which config is its own, however often it repeats a status", () =>
    Effect.gen(function* () {
      const commands: Array<string | undefined> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const subcommand = ["config", "status", "rev-parse"].find(
            (name) => ChildProcess.isStandardCommand(command) && command.args.includes(name),
          );
          commands.push(subcommand);
          if (subcommand === "rev-parse")
            return makeSuccessfulHandle("/repo/.git\n/repo/.git/worktrees/linked\n");
          return subcommand === "status" && commands.length < 6
            ? makeUnreadableFilesHandle("/repo/.git/worktrees/linked/config.worktree")
            : makeSuccessfulHandle("");
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );

      yield* driver
        .execute({
          operation: "test.status",
          cwd: yield* makeTmpDir(),
          args: ["status", "--porcelain"],
        })
        .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));

      // With hooks off, each status first reads which ones the config defines.
      assert.equal(commands.join(" "), "config status rev-parse config status config status");
    }),
  );

  it.effect("repeats as many statuses as may run at once, each after it asked for its config", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const atOnce = 8;
      let statuses = 0;
      const allRun = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) return makeSuccessfulHandle("");
          if (command.args[0] === "rev-parse")
            return makeSuccessfulHandle("/repo/.git\n/repo/.git/worktrees/linked\n");
          statuses += 1;
          if (statuses > atOnce) return makeSuccessfulHandle("");
          if (statuses === atOnce) yield* Deferred.succeed(allRun, undefined);
          const failed = makeUnreadableFilesHandle("/repo/.git/config");
          return ChildProcessSpawner.makeHandle({
            ...failed,
            exitCode: Effect.andThen(Deferred.await(allRun), failed.exitCode),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );

      yield* Effect.all(
        Array.from({ length: atOnce }, () =>
          driver.execute({ operation: "test.status", cwd, args: ["status", "--porcelain"] }),
        ),
        { concurrency: "unbounded" },
      );

      assert.equal(statuses, 2 * atOnce);
    }),
  );

  // Git then writes its own error right behind the program's words, on the same line.
  it.effect.each([
    ["diff", "diff.external", "exit 128"],
    ["status --porcelain", "filter.mine.process", "printf oops\ncat >/dev/null"],
  ] as const)(
    "does not repeat a %s whose program printed that and left the line open",
    ([command, setting, end]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const scripts = yield* makeTmpDir("git-hooks-");
        const program = NodePath.join(scripts, "program").replaceAll("\\", "/");
        NodeFS.writeFileSync(
          program,
          `#!/bin/sh\nprintf %s '${unreadableConfigMessage}' >&2\n${end}\n`,
          { mode: 0o755 },
        );
        yield* git(cwd, ["config", setting, `'${program}'`]);
        yield* writeTextFile(cwd, ".gitattributes", "README.md filter=mine\n");
        // With another size than the index has, a status does not read the file.
        const readme = NodePath.join(cwd, "README.md");
        NodeFS.writeFileSync(readme, NodeFS.readFileSync(readme, "utf8").toUpperCase());
        NodeFS.utimesSync(readme, 1, 1);
        const args = command.split(" ");
        const { driver, starts } = yield* countStarts(args);

        const failed = yield* driver
          .execute({ operation: "test.read", cwd, args })
          .pipe(Effect.flip);

        assert.equal(failed.exitCode, 128);
        assert.equal(failed.reason, "config_unreadable");
        assert.equal(starts(), 1);
      }),
  );

  // Git opens the repository of a submodule itself, and then ends with its own words alone. For the
  // last, Git 2.56 starts a Git in it instead, and adds an error when that fails. The file system
  // monitor of both diffs runs before Git 2.50 opens the submodule, which is before any filter.
  it.effect.each([
    // In one thread, because Git can otherwise die before another one started the program.
    ["grep", ["grep", "--recurse-submodules", "--threads=1", "--textconv", "nothing like this"]],
    ["ls-files", ["-c", "core.fsmonitor=PROGRAM", "ls-files", "--recurse-submodules", "nested"]],
    [
      "diff",
      [
        "-c",
        "core.fsmonitor=PROGRAM",
        "-c",
        "diff.submodule=log",
        "diff",
        "--ignore-submodules=dirty",
      ],
    ],
    [
      "diff-index",
      [
        "-c",
        "core.fsmonitor=PROGRAM",
        "diff-index",
        "--submodule=log",
        "--ignore-submodules=dirty",
        "-p",
        "HEAD",
      ],
    ],
    ["long status", ["-c", "diff.submodule=log", "status", "--ignore-submodules=dirty", "-v"]],
    [
      "status that is long again",
      [
        "-c",
        "diff.submodule=log",
        "status",
        "--porcelain",
        "--lon",
        "--ignore-submodules=dirty",
        "-v",
      ],
    ],
    [
      "long status of a file with the name of an option",
      [
        "-c",
        "diff.submodule=log",
        "status",
        "--ignore-submodules=dirty",
        "-v",
        "--",
        ".",
        "--porcelain",
      ],
    ],
    ["short status", ["status", "--porcelain"]],
    ["short status, with a config.worktree,", ["status", "--porcelain"]],
  ] as const)(
    "does not repeat a %s that ran a program and died reading the config of a submodule",
    ([name, command]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const scripts = yield* makeTmpDir("git-hooks-");
        const program = NodePath.join(scripts, "program").replaceAll("\\", "/");
        const ran = NodePath.join(scripts, "ran").replaceAll("\\", "/");
        NodeFS.writeFileSync(program, `#!/bin/sh\n: > '${ran}'\ncat "$@" 2>/dev/null\n`, {
          mode: 0o755,
        });
        yield* git(cwd, ["config", "filter.mine.clean", `'${program}'`]);
        yield* git(cwd, ["config", "diff.mine.textconv", `'${program}'`]);
        yield* git(cwd, ["config", "submodule.active", "."]);
        yield* writeTextFile(cwd, ".gitattributes", "README.md filter=mine diff=mine\n");
        yield* writeTextFile(cwd, ".gitmodules", '[submodule "nested"]\n\tpath = nested\n');
        const nested = NodePath.join(cwd, "nested");
        NodeFS.mkdirSync(nested);
        yield* initRepoWithCommit(nested);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "with a submodule"]);
        yield* git(nested, ["commit", "--allow-empty", "-m", "more"]);
        if (name.includes("long")) yield* git(cwd, ["add", "nested"]);
        // With another date than the index has, Git reads the file again, through the filter.
        NodeFS.utimesSync(NodePath.join(cwd, "README.md"), 1, 1);
        NodeFS.rmSync(ran, { force: true });
        if (name.includes("config.worktree"))
          yield* git(nested, ["config", "extensions.worktreeConfig", "true"]);
        const config = NodePath.join(
          nested,
          ".git",
          name.includes("config.worktree") ? "config.worktree" : "config",
        );
        NodeFS.rmSync(config, { force: true });
        NodeFS.mkdirSync(config);
        const args = command.map((arg) => arg.replace("PROGRAM", program));
        const { driver, starts } = yield* countStarts(args);

        const failed = yield* driver
          .execute({ operation: "test.submodule", cwd, args })
          .pipe(Effect.flip);

        assert.equal(failed.exitCode, 128);
        assert.equal(failed.reason, "config_unreadable");
        assert.isTrue(NodeFS.existsSync(ran));
        assert.equal(starts(), 1);
      }),
  );

  it.effect("does not repeat a restore that failed after a file system monitor printed that", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const scripts = yield* makeTmpDir("git-hooks-");
      const monitor = NodePath.join(scripts, "monitor").replaceAll("\\", "/");
      writeHookDyingLikeGit(monitor);
      const args = ["-c", `core.fsmonitor=${monitor}`, "-c", "core.fsmonitorHookVersion=2"];
      args.push("restore", "no-such-file");
      const { driver, starts } = yield* countStarts(args);

      const failed = yield* driver
        .execute({ operation: "test.restore", cwd, args })
        .pipe(Effect.flip);

      assert.equal(failed.reason, "config_unreadable");
      assert.equal(starts(), 1);
    }),
  );

  /** File access that tells which traces were removed, and a wait for one of them. */
  const watchTraces = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const removed = new Set<string>();
    const removals = yield* Queue.unbounded<void>();
    const traces: FileSystem.FileSystem = {
      ...fileSystem,
      makeTempFileScoped: (options) =>
        Effect.gen(function* () {
          let file = "";
          yield* Effect.addFinalizer(() => {
            removed.add(file);
            return Queue.offer(removals, undefined);
          });
          file = yield* fileSystem.makeTempFileScoped(options);
          return file;
        }),
    };
    const untilRemoved = (trace: () => string): Effect.Effect<void> =>
      Effect.suspend(() =>
        removed.has(trace())
          ? Effect.void
          : Effect.andThen(Queue.take(removals), untilRemoved(trace)),
      );
    return { traces, untilRemoved };
  });

  // What Git 2.56 writes when a command starts a file system monitor through a second Git.
  const monitorStart = (worktree: string, name: string, outcome = "ready") => [
    { event: "start", sid: name, argv: ["git", "reset"] },
    { event: "def_repo", sid: name, worktree },
    {
      event: "child_start",
      sid: name,
      child_id: 0,
      child_class: "fsmonitor",
      use_shell: false,
      argv: ["git", "fsmonitor--daemon", "start"],
    },
    { event: "start", sid: `${name}/starter`, argv: ["git", "fsmonitor--daemon", "start"] },
    { event: "def_repo", sid: `${name}/starter`, worktree },
    {
      event: "start",
      sid: `${name}/starter/monitor`,
      argv: ["/usr/lib/git-core/git", "fsmonitor--daemon", "run", "--detach", "--ipc-threads=8"],
    },
    { event: "def_repo", sid: `${name}/starter/monitor`, worktree },
    { event: "child_ready", sid: `${name}/starter`, child_id: 0, ready: outcome },
    { event: "atexit", sid: `${name}/starter`, code: outcome === "ready" ? 0 : 1 },
  ];
  const monitorEnd = { event: "atexit", sid: "own/starter/monitor", code: 0 };
  const longTrace = Array.from({ length: 1100 }, () => ({
    event: "data",
    sid: "own",
    value: "x".repeat(1024),
  }));
  it.effect.each([
    ["stops a monitor that started long before the end of the trace", true, longTrace],
    ["leaves a monitor that could not start", false, [monitorEnd], "error"],
    ["leaves a monitor whose start Git gave up on", false, [], "error"],
    ["leaves what runs in the place of a monitor that has ended", false, [monitorEnd]],
  ] as ReadonlyArray<
    readonly [name: string, stops: boolean, rest: ReadonlyArray<object>, outcome?: string]
  >)("%s", ([, stops, rest, outcome]) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { traces, untilRemoved } = yield* watchTraces;
      const stopped: Array<string | undefined> = [];
      let trace = "";
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) return makeSuccessfulHandle("");
          if (command.args[0] === "fsmonitor--daemon") stopped.push(command.options.cwd);
          if (command.args[0] !== "reset") return makeSuccessfulHandle("");
          trace = String(command.options.env?.GIT_TRACE2_EVENT);
          const events = [...monitorStart(cwd, "own", outcome), ...rest];
          writeTrace(command, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
          return makeSuccessfulHandle("");
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, traces),
        Effect.provide(layerServerConfig),
      );

      yield* driver.execute({ operation: "test.reset", cwd, args: ["reset"] });

      yield* untilRemoved(() => trace);
      assert.deepEqual(stopped, stops ? [cwd] : []);
    }),
  );

  it.effect("stops each monitor although others cannot be stopped, and logs no path", () =>
    Effect.gen(function* () {
      const gone = NodePath.join(yield* makeTmpDir(), "private-folder");
      const refused = yield* makeTmpDir();
      const cwd = yield* makeTmpDir();
      const { traces, untilRemoved } = yield* watchTraces;
      const { logger, warnings } = collectWarnings();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const stopped: Array<string | undefined> = [];
      let trace = "";
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        if (command.args[0] === "fsmonitor--daemon") {
          stopped.push(command.options.cwd);
          if (command.options.cwd === gone) return delegate.spawn(command);
          return Effect.succeed(
            command.options.cwd === refused
              ? makeFailedGitHandle("fatal: fsmonitor--daemon is not running\n")
              : makeSuccessfulHandle(""),
          );
        }
        trace = String(command.options.env?.GIT_TRACE2_EVENT);
        const events = [gone, refused, cwd].flatMap((worktree, index) =>
          monitorStart(worktree, `own/${index}`),
        );
        writeTrace(command, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
        return Effect.succeed(makeSuccessfulHandle(""));
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, traces),
        Effect.provide(layerServerConfig),
      );

      yield* driver
        .execute({ operation: "test.reset", cwd, args: ["reset"] })
        .pipe(Effect.provide(Logger.layer([logger])));

      yield* untilRemoved(() => trace);
      assert.deepEqual(stopped, [gone, refused, cwd]);
      assert.deepEqual(warnings, [
        ["could not stop a file system monitor that Git started", { exitCodes: [null, 128] }],
      ]);
    }),
  );

  // One that a traced command started would write to the trace for good. The command starts it by
  // name: one that asks the monitor what changed waits, without a limit, until the OS reports a file
  // change, and a busy macOS may never do that.
  describe.skipIf(!gitHasMonitor)("with Git's own file system monitor", () => {
    it.effect.each([
      ["ends the file system monitor that a traced command started", false],
      ["leaves the file system monitor that ran before a traced command", true],
    ] as const)("%s", ([, ranBefore]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        // Not through Effect, which ends the whole process group of a command: Git 2.50 leaves the
        // monitor in the group of the one that started it.
        const monitor = (action: string) =>
          Effect.sync(
            () =>
              NodeChildProcess.spawnSync("git", ["fsmonitor--daemon", action], {
                cwd,
                stdio: "ignore",
              }).status,
          );
        yield* Effect.addFinalizer(() => monitor("stop"));
        if (ranBefore) assert.equal(yield* monitor("start"), 0);
        const { traces, untilRemoved } = yield* watchTraces;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let stops = 0;
        let trace = "";
        let stopTrace = "";
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
          const own = String(command.options.env?.GIT_TRACE2_EVENT);
          if (command.args[1] === "start") trace = own;
          if (command.args[1] !== "stop") return delegate.spawn(command);
          stopTrace = own;
          stops += 1;
          // Windows removes the trace only when no monitor holds it.
          assert.isTrue(NodeFS.existsSync(trace));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, traces),
          Effect.provide(layerServerConfig),
        );

        const started = yield* driver.execute({
          operation: "test.startMonitor",
          cwd,
          args: ["fsmonitor--daemon", "start"],
          allowNonZeroExit: true,
        });
        // Git refuses to start a second one.
        assert.equal(started.exitCode, ranBefore ? 128 : 0);

        yield* untilRemoved(() => trace);
        // The stop has a trace too, which must not end in another stop.
        if (stops > 0) yield* untilRemoved(() => stopTrace);
        assert.equal(stops, ranBefore ? 0 : 1);
        assert.equal(yield* monitor("status"), ranBefore ? 0 : 1);
      }),
    );
  });

  // Git cannot open a folder as its config, and dies as it does when the file is being replaced.
  it.effect("does not repeat a pull whose merge died reading the config after a hook ran", () =>
    Effect.gen(function* () {
      const remote = yield* makeTmpDir("git-remote-");
      yield* initRepoWithCommit(remote);
      const cwd = NodePath.join(yield* makeTmpDir(), "clone");
      yield* git(remote, ["clone", "--quiet", ".", cwd]);
      yield* git(remote, ["commit", "--allow-empty", "-m", "more"]);
      const config = NodePath.join(cwd, ".git", "config");
      const ran = NodePath.join(cwd, "ran");
      NodeFS.writeFileSync(
        NodePath.join(cwd, ".git", "hooks", "reference-transaction"),
        `#!/bin/sh\n[ "$1" = committed ] && [ ! -e '${ran}' ] || exit 0\n: > '${ran}'\n` +
          `mv '${config}' '${config}.saved'\nmkdir '${config}'\n`,
        { mode: 0o755 },
      );
      const args = ["pull", "--quiet", "--ff-only"];
      const { driver, starts } = yield* countStarts(args);

      const failed = yield* driver.execute({ operation: "test.pull", cwd, args }).pipe(Effect.flip);

      assert.equal(failed.exitCode, 128);
      assert.isTrue(NodeFS.existsSync(ran));
      assert.equal(starts(), 1);
    }),
  );

  it.effect("does not repeat a restore whose trace arrives in short reads", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const hooks = yield* makeTmpDir("git-hooks-");
      writeHookDyingLikeGit(NodePath.join(hooks, "post-checkout"));
      yield* writeTextFile(cwd, ".gitattributes", "README.md filter=nested\n");
      const args = ["-c", `core.hooksPath=${hooks}`, "-c", "filter.nested.smudge=git version"];
      args.push("restore", "README.md");
      NodeFS.rmSync(NodePath.join(cwd, "README.md"));
      let shortReads = 0;
      const fileSystem = yield* FileSystem.FileSystem;
      // The first read ends right after the last event of the Git that the filter started.
      const inShortReads = FileSystem.make({
        ...fileSystem,
        open: (file, options) =>
          fileSystem.open(file, options).pipe(
            Effect.map((opened): FileSystem.File => {
              if (!file.includes("t3code-git-trace2-")) return opened;
              let rest: Uint8Array | undefined;
              return {
                ...opened,
                [FileSystem.FileTypeId]: FileSystem.FileTypeId,
                stat: opened.stat,
                seek: (offset, from) => opened.seek(offset, from),
                readAlloc: (size) =>
                  Effect.suspend(() => {
                    if (rest !== undefined) {
                      const bytes = rest;
                      rest = undefined;
                      return Effect.succeedSome(bytes);
                    }
                    return Effect.map(
                      opened.readAlloc(size),
                      Option.map((bytes) => {
                        const text = Buffer.from(bytes);
                        const end = text.indexOf("\n", text.indexOf('"event":"atexit"')) + 1;
                        if (end === text.length) return bytes;
                        shortReads += 1;
                        rest = bytes.subarray(end);
                        return bytes.subarray(0, end);
                      }),
                    );
                  }),
              };
            }),
          ),
      });
      const { driver, starts } = yield* countStarts(args).pipe(
        Effect.provideService(FileSystem.FileSystem, inShortReads),
      );

      yield* driver.execute({ operation: "test.restore", cwd, args }).pipe(Effect.flip);

      assert.equal(shortReads, 1);
      assert.equal(starts(), 1);
    }),
  );

  it.effect("repeats a hook run that itself died reading the config, before it ran the hook", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const ran = NodePath.join(cwd, "ran");
      const hook = NodePath.join(cwd, ".git", "hooks", "post-checkout");
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho ran >> '${ran}'\n`, { mode: 0o755 });
      const config = NodePath.join(cwd, ".git", "config");
      NodeFS.renameSync(config, `${config}.saved`);
      NodeFS.mkdirSync(config);
      const args = ["hook", "run", "post-checkout"];
      const { driver, starts } = yield* countStarts(args, () => {
        NodeFS.rmdirSync(config);
        NodeFS.renameSync(`${config}.saved`, config);
      });

      // As inherited when a Git that is traced itself, such as one with a hook, started the server.
      const parent = isWindowsHost ? "git_trace2_parent_sid" : "GIT_TRACE2_PARENT_SID";
      const env = { ...(yield* HostProcess.Environment), [parent]: "outer" };
      yield* driver
        .execute({ operation: "test.hook", cwd, args })
        .pipe(Effect.provideService(HostProcess.Environment, env));

      assert.equal(starts(), 2);
      assert.equal(NodeFS.readFileSync(ran, "utf8"), "ran\n");
    }),
  );

  it.effect.each(["createWorktree", "switchRef"] as const)(
    "tracks a remote start point once another process releases the config lock: %s",
    (operation) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/feature/tracked`]);
        yield* git(cwd, ["fetch", "origin"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lockPath = path.join(cwd, ".git", "config.lock");
        yield* fileSystem.writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
          lockPath,
        );

        if (operation === "createWorktree") {
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "tracked"),
            refName: "origin/feature/tracked",
            newRefName: "feature/tracked",
          });
        } else {
          const switched = yield* driver.switchRef({ cwd, refName: "origin/feature/tracked" });
          assert.equal(switched.refName, "feature/tracked");
        }

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature/tracked@{upstream}"]),
          "origin/feature/tracked",
        );
      }),
  );

  it.effect("leaves no untracked branch behind when the config stays locked during a switch", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "upstream", remote]);
      yield* git(cwd, ["push", "upstream", `${initialBranch}:refs/heads/feature`]);
      yield* git(cwd, ["fetch", "upstream"]);
      const fileSystem = yield* FileSystem.FileSystem;
      const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
      yield* fileSystem.writeFileString(lockPath, "");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      yield* driver.switchRef({ cwd, refName: "upstream/feature" }).pipe(Effect.flip);
      assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      assert.equal(yield* git(cwd, ["branch", "--list", "feature"]), "");

      yield* fileSystem.remove(lockPath);
      const switched = yield* driver.switchRef({ cwd, refName: "upstream/feature" });
      assert.equal(switched.refName, "feature");
      assert.equal(
        yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
        "upstream/feature",
      );
    }),
  );

  it.effect("fetches a remote branch into a tracking branch past another process's lock", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/pr-head`]);
      const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
      yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
      const { driver, failures } = yield* makeDriverReleasingLock(
        (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
        lockPath,
      );

      yield* driver.fetchRemoteBranch({
        cwd,
        remoteName: "origin",
        remoteBranch: "pr-head",
        localBranch: "review/pr-head",
      });

      assert.equal(yield* Ref.get(failures), 1);
      assert.equal(
        yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
        "origin/pr-head",
      );
    }),
  );

  // regression: #12485 explain fetch failures without exposing remote output
  it.effect("explains a real fetch failure for a missing local remote", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const missingRemote = `${cwd}/private-missing-remote`;
      yield* git(cwd, ["remote", "add", "origin", missingRemote]);
      const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
      assert.include(error.detail, "could not access the remote repository");
      assert.equal(error.exitCode, 128);
      assert.isAbove(error.stderrLength ?? 0, 0);
      assert.notInclude(error.detail, missingRemote);
      assert.notProperty(error, "stderr");
    }),
  );

  it.effect("fetches from a configured remote whose name looks like an option", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      // Remote names come from .git/config. Read as an option, this one runs `touch` in cwd.
      const remoteName = "--upload-pack=touch${IFS}t3-marker;false";
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, [
        "push",
        remote,
        `HEAD:refs/heads/${initialBranch}`,
        "HEAD:refs/pull/7/head",
      ]);
      yield* git(cwd, ["config", `remote.${remoteName}.url`, remote]);

      assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), remoteName);
      yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: initialBranch });
      yield* driver.fetchRemote({ cwd, remoteName });
      const head = yield* driver.fetchRefCommit({ cwd, ref: "refs/pull/7/head" });

      assert.isFalse(yield* fileSystem.exists((yield* Path.Path).join(cwd, "t3-marker")));
      assert.equal(head.commitSha, yield* git(cwd, ["rev-parse", "HEAD"]));
      assert.equal(
        yield* git(cwd, ["rev-parse", `refs/remotes/${remoteName}/${initialBranch}`]),
        head.commitSha,
      );
    }),
  );

  it.effect("ensureRemote reuses an existing remote across ssh/https transport variants", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);

      const reusedForSsh = yield* driver.ensureRemote({
        cwd,
        preferredName: "pingdotgg",
        url: "git@github.com:pingdotgg/t3code.git",
      });
      assert.equal(reusedForSsh, "origin");

      const reusedForSshScheme = yield* driver.ensureRemote({
        cwd,
        preferredName: "pingdotgg",
        url: "ssh://git@github.com/pingdotgg/t3code",
      });
      assert.equal(reusedForSshScheme, "origin");

      const reusedForBareSshScheme = yield* driver.ensureRemote({
        cwd,
        preferredName: "pingdotgg",
        url: "ssh://github.com/pingdotgg/t3code",
      });
      assert.equal(reusedForBareSshScheme, "origin");

      const reusedForSshPort = yield* driver.ensureRemote({
        cwd,
        preferredName: "pingdotgg",
        url: "ssh://git@github.com:22/pingdotgg/t3code",
      });
      assert.equal(reusedForSshPort, "origin");

      const reusedForSshWithPort = yield* driver.ensureRemote({
        cwd,
        preferredName: "pingdotgg",
        url: "ssh://git@github.com:22/pingdotgg/t3code.git",
      });
      assert.equal(reusedForSshWithPort, "origin");

      const addedForFork = yield* driver.ensureRemote({
        cwd,
        preferredName: "octocat",
        url: "git@github.com:octocat/t3code.git",
      });
      assert.equal(addedForFork, "octocat");
      assert.equal(yield* git(cwd, ["remote"]), "octocat\norigin");
    }),
  );
});

it.layer(layerTest)("Git remote worktree bases", (it) => {
  // A single-branch clone fetches its one branch, so a commit pushed on another one arrives only
  // when asked for by its SHA; a remote without it leaves the next one to be asked.
  it.effect("fetches a commit its branches do not reach from the first remote that has it", () =>
    Effect.gen(function* () {
      const source = yield* makeTmpDir("git-source-");
      const fork = yield* makeTmpDir("git-fork-");
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { initialBranch } = yield* initRepoWithCommit(source);
      yield* git(fork, ["init", "--bare"]);
      yield* git(source, ["push", fork, `HEAD:refs/heads/${initialBranch}`]);
      yield* git(source, ["checkout", "-b", "feature"]);
      yield* git(source, ["commit", "--allow-empty", "-m", "on feature"]);
      const sha = yield* git(source, ["rev-parse", "HEAD"]);
      // --no-local copies objects as a remote clone does: only what its one branch reaches.
      yield* git(cwd, ["clone", "--no-local", "--single-branch", "-b", initialBranch, source, "."]);
      yield* git(cwd, ["remote", "rename", "origin", "upstream"]);
      yield* git(cwd, ["remote", "add", "origin", fork]);
      const hasCommit = driver
        .execute({
          operation: "GitVcsDriver.test.hasCommit",
          cwd,
          args: ["cat-file", "-e", `${sha}^{commit}`],
          allowNonZeroExit: true,
        })
        .pipe(Effect.map((result) => result.exitCode === 0));
      yield* driver.fetchRemote({ cwd, remoteName: "origin" });
      yield* driver.fetchRemote({ cwd, remoteName: "upstream" });
      assert.isFalse(yield* hasCommit);

      assert.deepEqual(yield* driver.fetchCommit({ cwd, commitSha: sha }), {
        fetchedFrom: "upstream",
        remoteNames: ["origin", "upstream"],
      });
      assert.isTrue(yield* hasCommit);
      assert.deepEqual(
        yield* driver.fetchCommit({ cwd, commitSha: "1234567890abcdef1234567890abcdef12345678" }),
        { fetchedFrom: null, remoteNames: ["origin", "upstream"] },
      );
      yield* git(cwd, ["remote", "rename", "origin", "fork"]);
      yield* git(source, ["push", fork, `${sha}:refs/tags/shared-base`]);
      assert.deepEqual(
        yield* driver.fetchCommit({ cwd, commitSha: sha, preferredRemote: "upstream" }),
        { fetchedFrom: "upstream", remoteNames: ["upstream", "fork"] },
      );
      yield* git(cwd, ["remote", "remove", "fork"]);
      yield* git(cwd, ["remote", "remove", "upstream"]);
      assert.deepEqual(
        yield* driver.fetchCommit({ cwd, commitSha: "1234567890abcdef1234567890abcdef12345678" }),
        { fetchedFrom: null, remoteNames: [] },
      );
    }),
  );

  // origin lacks the commit, `broken` names no repository, and `upstream` holds the commit.
  it.effect(
    "keeps asking the remotes after one fails, and reports that failure when none has it",
    () =>
      Effect.gen(function* () {
        const source = yield* makeTmpDir("git-source-");
        const fork = yield* makeTmpDir("git-fork-");
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const { initialBranch } = yield* initRepoWithCommit(source);
        yield* git(fork, ["init", "--bare"]);
        yield* git(source, ["push", fork, `HEAD:refs/heads/${initialBranch}`]);
        yield* git(source, ["checkout", "-b", "feature"]);
        yield* git(source, ["commit", "--allow-empty", "-m", "on feature"]);
        const sha = yield* git(source, ["rev-parse", "HEAD"]);
        yield* git(cwd, [
          "clone",
          "--no-local",
          "--single-branch",
          "-b",
          initialBranch,
          source,
          ".",
        ]);
        yield* git(cwd, ["remote", "remove", "origin"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        const missing = yield* makeTmpDir("git-missing-");
        yield* git(cwd, ["remote", "add", "broken", `${missing}/gone.git`]);
        yield* git(cwd, ["remote", "add", "upstream", source]);

        assert.deepEqual(yield* driver.fetchCommit({ cwd, commitSha: sha }), {
          fetchedFrom: "upstream",
          remoteNames: ["origin", "broken", "upstream"],
        });
        const error = yield* driver
          .fetchCommit({ cwd, commitSha: "1234567890abcdef1234567890abcdef12345678" })
          .pipe(Effect.flip);
        assert.include(error.detail, "could not access the remote repository");
        assert.notInclude(error.detail, missing);
        assert.match(error.diagnostics ?? "", /^Remote broken: Phases: /);
      }),
  );

  // Azure DevOps names the missing object in its own words. The script stands in for its server:
  // it prints what Git printed when asked Azure DevOps for a commit nobody had pushed.
  it.effect.skipIf(isWindowsHost)(
    "reads Azure DevOps's missing-object reply as a lacking remote",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const server = yield* makeTmpDir("git-azure-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", server]);
        const sha = "1234567890abcdef1234567890abcdef12345678";
        const answerWith = (object: string) =>
          Effect.gen(function* () {
            const script = path.join(server, "upload-pack.sh");
            yield* fileSystem.writeFileString(
              script,
              [
                "#!/bin/sh",
                `echo "fatal: git fetch-pack: expected ACK/NAK, got '?TF401035: The object '${object}' does not exist.'" >&2`,
                'echo "fatal: the remote end hung up unexpectedly" >&2',
                "exit 128",
                "",
              ].join("\n"),
            );
            yield* fileSystem.chmod(script, 0o755);
            yield* git(cwd, ["config", "remote.origin.uploadpack", script]);
          });

        yield* answerWith(sha);
        assert.deepEqual(yield* driver.fetchCommit({ cwd, commitSha: sha }), {
          fetchedFrom: null,
          remoteNames: ["origin"],
        });
        // A reply about another object says nothing about the one asked for.
        yield* answerWith("abcdefabcdefabcdefabcdefabcdefabcdefabcd");
        const error = yield* driver.fetchCommit({ cwd, commitSha: sha }).pipe(Effect.flip);
        assert.match(error.diagnostics ?? "", /^Remote origin: /);
      }),
  );

  // A protocol v0 server without uploadpack.allow*SHA1InWant refuses any SHA it does not
  // advertise, so only fetching its branches and tags shows whether it has the commit.
  it.effect("fetches a commit a server refuses by SHA through the refs it advertises", () =>
    Effect.gen(function* () {
      const source = yield* makeTmpDir("git-source-");
      const remote = yield* makeTmpDir("git-remote-");
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { initialBranch } = yield* initRepoWithCommit(source);
      // The server does give the commits its refs name, so each one asked for sits below a tip.
      yield* git(source, ["checkout", "-b", "feature"]);
      yield* git(source, ["commit", "--allow-empty", "-m", "on feature"]);
      const onBranch = yield* git(source, ["rev-parse", "HEAD"]);
      yield* git(source, ["commit", "--allow-empty", "-m", "feature tip"]);
      yield* git(source, ["checkout", "--detach"]);
      yield* git(source, ["commit", "--allow-empty", "-m", "tagged only"]);
      const tagOnly = yield* git(source, ["rev-parse", "HEAD"]);
      yield* git(source, ["commit", "--allow-empty", "-m", "tag tip"]);
      yield* git(source, ["tag", "pushed-tag"]);
      yield* git(source, ["checkout", initialBranch]);
      yield* git(remote, ["clone", "--bare", "--no-local", source, "."]);
      yield* git(remote, ["--git-dir=.", "config", "uploadpack.allowReachableSHA1InWant", "false"]);
      yield* git(remote, ["--git-dir=.", "config", "uploadpack.allowAnySHA1InWant", "false"]);
      yield* git(cwd, ["clone", "--no-local", "--single-branch", "-b", initialBranch, remote, "."]);
      yield* git(cwd, ["config", "protocol.version", "0"]);
      const hasObject = (sha: string) =>
        driver
          .execute({
            operation: "GitVcsDriver.test.hasObject",
            cwd,
            args: ["cat-file", "-e", sha],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => result.exitCode === 0));
      assert.isFalse(yield* hasObject(onBranch));

      for (const sha of [tagOnly, onBranch]) {
        assert.deepEqual(yield* driver.fetchCommit({ cwd, commitSha: sha }), {
          fetchedFrom: "origin",
          remoteNames: ["origin"],
        });
        assert.isTrue(yield* hasObject(sha));
      }
      assert.deepEqual(
        yield* driver.fetchCommit({ cwd, commitSha: "1234567890abcdef1234567890abcdef12345678" }),
        { fetchedFrom: null, remoteNames: ["origin"] },
      );
      assert.equal(yield* git(cwd, ["for-each-ref", "refs/t3code/"]), "");
      // FETCH_HEAD belongs to whichever fetch ran last in the checkout.
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, ".git", "FETCH_HEAD")));
    }),
  );

  it.effect("looks a named branch up on the only remote when that remote is not origin", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "upstream", remote]);
      yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/release"]);
      const head = yield* git(cwd, ["rev-parse", "HEAD"]);

      assert.deepEqual(yield* driver.resolveWorktreeBaseRemote({ cwd, refName: "release" }), {
        remoteName: "upstream",
        branchName: "release",
      });
      assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "release" }), {
        commitSha: head,
        remoteRefName: "upstream/release",
      });
      yield* git(cwd, ["remote", "add", "origin", remote]);
      assert.deepEqual(yield* driver.resolveWorktreeBaseRemote({ cwd, refName: "release" }), {
        remoteName: "origin",
        branchName: "release",
      });
      yield* git(cwd, ["remote", "remove", "origin"]);
      yield* git(cwd, ["remote", "remove", "upstream"]);
      assert.isNull(yield* driver.resolveWorktreeBaseRemote({ cwd, refName: "release" }));
    }),
  );

  // Another fetch in the checkout, such as the status poll, rewrites FETCH_HEAD at any time.
  it.effect("reads a fetched ref from a ref of its own, leaving FETCH_HEAD to other fetches", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", `HEAD:refs/heads/${initialBranch}`]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "pull request head"]);
      const prHead = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* git(cwd, ["push", "origin", "HEAD:refs/pull/7/head"]);
      yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
      yield* git(cwd, ["fetch", "origin", initialBranch]);
      const fetchHead = path.join(cwd, ".git", "FETCH_HEAD");
      const otherFetch = yield* fileSystem.readFileString(fetchHead);

      assert.deepEqual(yield* driver.fetchRefCommit({ cwd, ref: "refs/pull/7/head" }), {
        commitSha: prHead,
      });
      assert.equal(yield* fileSystem.readFileString(fetchHead), otherFetch);
      assert.equal(yield* git(cwd, ["for-each-ref", "refs/t3code/"]), "");
    }),
  );

  // A restart between a fetch and its cleanup, or a delete that failed, leaves a prefix behind.
  // Each is deleted on its own: one that Git cannot delete would otherwise keep every later
  // fetch's refs too.
  it.effect("deletes the scratch refs earlier fetches left, keeping a running fetch's", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", `HEAD:refs/heads/${initialBranch}`]);
      const head = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* TestClock.adjust("1 day");
      const now = yield* Clock.currentTimeMillis;
      const cutAt = now - 2 * 60 * 60_000;
      const running = `refs/t3code/fetch/${now - 60_000}-b2c4e6a8-1d3f-4a5b-8c7d-9e0f1a2b3c4d/ref`;
      const stuck = `refs/t3code/fetch/${cutAt}-0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e/ref`;
      for (const ref of [
        // Named before prefixes carried their start time.
        "refs/t3code/fetch/5f0c2a8e-9b1d-4c3e-8a7f-2d6b4e1c9a03/heads/main",
        `refs/t3code/fetch/${cutAt}-7a9c1e3f-5b2d-4e6a-9c8b-0d1f2e3a4b5c/ref`,
        running,
        stuck,
      ]) {
        yield* git(cwd, ["update-ref", ref, head]);
      }
      // A delete killed between locking a ref and removing it leaves the lock behind.
      const lockPath = yield* git(cwd, ["rev-parse", "--git-path", `${stuck}.lock`]);
      yield* writeTextFile(cwd, lockPath, `${head}\n`);

      assert.deepEqual(yield* driver.fetchRefCommit({ cwd, ref: `refs/heads/${initialBranch}` }), {
        commitSha: head,
      });
      const left = yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3code/"]);
      assert.deepEqual(left.split("\n").sort(), [running, stuck].sort());
    }),
  );

  it.effect("creates a worktree from the latest fetched remote commit", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const peer = yield* makeTmpDir("git-peer-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", `refs/heads/${initialBranch}`]);
      const beforeFetch = yield* git(cwd, ["rev-parse", `refs/remotes/origin/${initialBranch}`]);

      yield* git(peer, ["clone", remote, "."]);
      yield* git(peer, ["config", "user.email", "test@test.com"]);
      yield* git(peer, ["config", "user.name", "Test"]);
      yield* writeTextFile(peer, "remote-change.txt", "remote\n");
      yield* git(peer, ["add", "remote-change.txt"]);
      yield* git(peer, ["commit", "-m", "remote change"]);
      yield* git(peer, ["push", "origin", initialBranch]);
      const remoteHead = yield* git(peer, ["rev-parse", "HEAD"]);
      assert.notEqual(beforeFetch, remoteHead);

      yield* git(peer, ["push", "origin", "HEAD:refs/heads/unrelated"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.fetchRemote({
        cwd,
        remoteName: "origin",
        refName: `origin/${initialBranch}`,
      });
      assert.isFalse(
        yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
      );

      assert.equal(
        yield* driver.remoteBranchExists({
          cwd,
          remoteName: "origin",
          refName: initialBranch,
        }),
        true,
      );
      assert.equal(
        yield* driver.remoteBranchExists({
          cwd,
          remoteName: "origin",
          refName: "local-only",
        }),
        false,
      );

      const resolvedBase = yield* driver.resolveRemoteTrackingCommit({
        cwd,
        refName: initialBranch,
        fallbackRemoteName: "origin",
      });
      const explicitlyResolvedBase = yield* driver.resolveRemoteTrackingCommit({
        cwd,
        refName: `origin/${initialBranch}`,
        fallbackRemoteName: "origin",
      });

      assert.deepEqual(resolvedBase, {
        commitSha: remoteHead,
        remoteRefName: `origin/${initialBranch}`,
      });
      assert.deepEqual(explicitlyResolvedBase, resolvedBase);
      assert.equal(yield* git(cwd, ["rev-parse", initialBranch]), beforeFetch);

      const pathService = yield* Path.Path;
      const worktreePath = pathService.join(
        yield* makeTmpDir("git-fetched-worktrees-"),
        "fetched-origin",
      );
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: resolvedBase.commitSha,
        newRefName: "t3code/fetched-origin",
        baseRefName: resolvedBase.remoteRefName,
      });

      assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
      const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
      const comparisonBase = preview.sources.find(
        (source) => source.kind === "branch-range",
      )!.baseRef;
      assert.equal(
        yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]),
        remoteHead,
      );
      assert.equal(
        yield* driver.readConfigValue(worktreePath, "branch.t3code/fetched-origin.remote"),
        null,
      );
      const status = yield* driver.statusDetails(worktreePath);
      assert.equal(status.aheadCount, 0);
      assert.equal(status.aheadOfDefaultCount, 0);

      yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "local-only" });
      assert.isTrue(
        yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
      );
    }),
  );

  it.effect(
    "fetches the remote default for an omitted base and keeps an explicit HEAD in a single-branch clone",
    () =>
      Effect.gen(function* () {
        const source = yield* makeTmpDir("git-source-");
        const remote = yield* makeTmpDir("git-remote-");
        const cwd = yield* makeTmpDir("git-topic-");
        yield* initRepoWithCommit(source);
        yield* git(source, ["branch", "-M", "trunk"]);
        const trunk = yield* git(source, ["rev-parse", "HEAD"]);
        yield* git(remote, ["init", "--bare", "--initial-branch=trunk"]);
        yield* git(source, ["push", remote, "trunk"]);
        yield* git(source, ["checkout", "-b", "main"]);
        yield* git(source, ["commit", "--allow-empty", "-m", "secondary branch"]);
        yield* git(source, ["push", remote, "main"]);
        yield* git(cwd, [
          "clone",
          "--single-branch",
          "--branch",
          "main",
          "--origin",
          "upstream",
          remote,
          ".",
        ]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.isNull(yield* driver.resolveDefaultBranchName(cwd, "upstream"));
        const strategy = yield* defaultWorktreeStrategy(driver, cwd);
        assert.isTrue(strategy.startFromOrigin);
        const secondary = yield* git(cwd, ["rev-parse", "HEAD"]);
        assert.notEqual(secondary, trunk);
        const automatic = yield* driver.fetchWorktreeBaseCommit({ cwd, refName: strategy.baseRef });
        const explicit = yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "HEAD" });
        assert.deepEqual(
          { automatic, explicit },
          {
            automatic: { commitSha: trunk, remoteRefName: "upstream/trunk" },
            explicit: null,
          },
        );
        // Some remotes still point HEAD at an unborn branch after pushing the first real branch.
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/unborn"]);
        yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/trunk"]);
        const fetchDefault = driver.fetchWorktreeBaseCommit({ cwd, refName: strategy.baseRef });
        assert.deepEqual(yield* fetchDefault, {
          commitSha: secondary,
          remoteRefName: "upstream/main",
        });
        yield* git(remote, ["--git-dir=.", "update-ref", "refs/heads/master", trunk]);
        yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/main"]);
        assert.deepEqual(yield* fetchDefault, {
          commitSha: trunk,
          remoteRefName: "upstream/master",
        });
        yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/master"]);
        assert.equal((yield* Effect.flip(fetchDefault))._tag, "GitCommandError");
      }),
  );

  it.effect("fetches the selected worktree base for Changes", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const fork = yield* makeTmpDir("git-fork-");
      const source = yield* makeTmpDir("git-source-");
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "-M", "stable"]);
      yield* git(fork, ["init", "--bare"]);
      yield* git(source, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", fork]);
      yield* git(cwd, ["remote", "add", "upstream", source]);
      yield* git(cwd, ["push", "origin", "stable"]);
      yield* git(cwd, ["push", "-u", "upstream", "stable:release"]);
      const localHead = yield* git(cwd, ["rev-parse", "HEAD"]);

      yield* writeTextFile(cwd, "fork.txt", "fork-only work\n");
      yield* git(cwd, ["add", "fork.txt"]);
      yield* git(cwd, ["commit", "-m", "fork work"]);
      yield* git(cwd, ["push", "origin", "HEAD:refs/heads/release"]);
      yield* git(cwd, ["reset", "--hard", localHead]);

      // Advance the source without updating this checkout's tracking refs.
      yield* writeTextFile(cwd, "upstream.txt", "upstream-only work\n");
      yield* git(cwd, ["add", "upstream.txt"]);
      yield* git(cwd, ["commit", "-m", "source advance"]);
      const remoteHead = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* git(source, ["--git-dir=.", "fetch", cwd, "stable:refs/heads/release"]);
      yield* git(cwd, ["reset", "--hard", localHead]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const fetched = yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "stable" });
      assert.deepEqual(fetched, {
        commitSha: remoteHead,
        remoteRefName: "upstream/release",
      });
      yield* git(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);
      assert.deepEqual(
        yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "upstream/release" }),
        { commitSha: remoteHead, remoteRefName: "upstream/release" },
      );
      yield* git(cwd, ["branch", "--unset-upstream", "stable"]);
      assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "stable" }), {
        commitSha: localHead,
        remoteRefName: "origin/stable",
      });
      assert.equal(yield* git(cwd, ["rev-parse", "stable"]), localHead);

      const path = yield* Path.Path;
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "feature");
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: fetched!.commitSha,
        newRefName: "feature/from-upstream",
        baseRefName: `refs/remotes/${fetched!.remoteRefName}`,
      });
      assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
      yield* writeTextFile(worktreePath, "feature.txt", "feature work\n");
      yield* git(worktreePath, ["add", "feature.txt"]);
      yield* git(worktreePath, ["commit", "-m", "feature work"]);

      const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
      const changes = preview.sources.find((source) => source.kind === "branch-range")!;
      assert.deepStrictEqual(changes.files, [
        {
          path: "feature.txt",
          previousPath: null,
          changeType: "new",
          additions: 1,
          deletions: 0,
        },
      ]);
      assert.include(changes.diff, "+feature work");
      assert.notInclude(changes.diff, "upstream-only work");
      const status = yield* driver.statusDetailsLocal(worktreePath, {
        includeBranchChanges: true,
      });
      assert.strictEqual(status.aheadCount, 1);
      assert.strictEqual(status.branchChanges?.insertions, 1);
      assert.strictEqual(status.branchChanges?.deletions, 0);
      // gh pr create consumes this setting verbatim as the hosted target branch.
      assert.equal(
        yield* driver.readConfigValue(worktreePath, "branch.feature/from-upstream.t3-merge-base"),
        "release",
      );
      assert.equal(changes.baseRef, "upstream/release");
    }),
  );

  it.effect("does not use a deleted remote worktree base's stale tracking commit", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", `${initialBranch}:release`]);
      yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/release"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      assert.equal(
        yield* git(cwd, ["rev-parse", "refs/remotes/origin/release"]),
        yield* git(cwd, ["rev-parse", "HEAD"]),
      );
      assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }));
      yield* git(cwd, ["remote", "remove", "origin"]);
      assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }));
    }),
  );

  it.effect("fetches a worktree base without downloading tags", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      const localHead = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "tagged release"]);
      const remoteHead = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* git(cwd, ["tag", "v1"]);
      yield* git(cwd, ["push", "origin", initialBranch, "v1"]);
      yield* git(cwd, ["tag", "-d", "v1"]);
      yield* git(cwd, ["reset", "--hard", localHead]);
      yield* git(cwd, ["update-ref", "-d", `refs/remotes/origin/${initialBranch}`]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }), {
        commitSha: remoteHead,
        remoteRefName: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["tag", "--list", "v1"]), "");
    }),
  );

  it.effect("fetches the remote a caller already resolved for the worktree base", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", initialBranch]);
      const head = yield* git(cwd, ["rev-parse", "HEAD"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "unpublished" }));
      assert.deepEqual(
        yield* driver.fetchWorktreeBaseCommit({
          cwd,
          refName: "unpublished",
          remote: { remoteName: "origin", branchName: initialBranch },
        }),
        { commitSha: head, remoteRefName: `origin/${initialBranch}` },
      );
    }),
  );

  it.effect("fails instead of falling back when the worktree base remote is unreachable", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", `${cwd}/missing.git`]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const error = yield* driver
        .fetchWorktreeBaseCommit({ cwd, refName: initialBranch })
        .pipe(Effect.flip);
      assert.equal(error._tag, "GitCommandError");
    }),
  );
});
