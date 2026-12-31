// @effect-diagnostics nodeBuiltinImport:off - these fixtures observe native filesystem paths or Node child process behavior directly.
import type { WorktreeSubmodules } from "@t3tools/contracts/environment";
import { GitCommandError } from "@t3tools/contracts/git";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";

import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Redacted from "effect/Redacted";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import {
  GIT_CHECKOUT_FORMATS,
  GIT_CHECKOUT_MESSAGES_WITHOUT_FORMAT,
} from "./gitCheckoutMessages.testkit.ts";
import {
  gitErrorLines,
  gitErrorShapes,
  gitFailureFacts,
  makeGitVcsDriverCore,
  parseGitCheckoutProgressLine,
} from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { prepareLinkedWorktreeRemoval, windowsRemovalStage } from "./worktreeRemoval.ts";
import {
  decodeReleaseRequest,
  queueWorktreeRelease,
  recoverInterruptedWorktree,
} from "../workspace/worktreeRelease.ts";
import {
  getWorkspaceInDatabase,
  setReleaseStageInDatabase,
} from "../workspace/WorktreeOwnershipStore.ts";
import { WORKTREE_OWNERSHIP_SCHEMA_SQL } from "../persistence/CodeShipMigrations/078_WorktreeOwnership.ts";
import { WorkspaceStatFs } from "../resourceTelemetry/HostResources.ts";
import * as ServerConfig from "../config.ts";
import { existingWorkspacePath } from "../workspace/workspaceLease.ts";
import {
  familyCheckoutHook,
  pendingFamilyCheckoutHook,
  runningFamilyCheckoutHook,
} from "./familyWorktreeCheckout.ts";
import {
  layerServerConfig,
  layerTest,
  makeFailedGitHandle,
  makeSuccessfulHandle,
  makeTmpDir,
  makeUnreadableConfigHandle,
  writeTextFile,
  git,
  initRepoWithCommit,
  withGitFileProtocol,
  makeFailedHandle,
  unreadableConfigMessage,
  writeTrace,
} from "./GitVcsDriverCore.testkit.ts";

const encodeGitCommandError = Schema.encodeEffect(Schema.fromJsonString(GitCommandError));

function collectWarnings() {
  const warnings: Array<unknown> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return { logger, warnings };
}

const traceErrorEvent = (msg: string, fmt: string, file = "usage.c") =>
  `${JSON.stringify({ event: "error", sid: "1/2", thread: "main", file, line: 92, msg, fmt })}\n`;

const listedWorktreePaths = (stdout: string) =>
  stdout
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => NodePath.normalize(field.slice("worktree ".length)));

it.layer(layerTest)("Git worktree creation", (it) => {
  it.effect("starts a new branch from a branch that exists only on the remote", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", "HEAD:refs/heads/cs/remote-only"]);
      yield* git(cwd, ["fetch", "origin"]);
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "remote-only");

      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: "cs/remote-only",
        newRefName: "land/remote-only",
      });

      assert.equal(
        yield* git(worktreePath, ["rev-parse", "HEAD"]),
        yield* git(cwd, ["rev-parse", "origin/cs/remote-only"]),
      );
    }),
  );

  it.effect.each(["current", "legacy"] as const)(
    "preserves another creator's worktree on its new branch at the same path (%s)",
    (version) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = NodePath.join(yield* makeTmpDir("git-worktrees-"), "contested");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const reachedAdd = yield* Deferred.make<void>();
        let paused = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("worktree") &&
              command.args.includes("add")
            ) {
              if (command.args.includes("-h")) {
                return version === "legacy"
                  ? makeFailedHandle("usage: git worktree add [--lock]")
                  : yield* delegate.spawn(command);
              }
              if (!paused) {
                paused = true;
                yield* Deferred.succeed(reachedAdd, undefined);
                return yield* Effect.never;
              }
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const creator = yield* driver
          .createWorktree({
            cwd,
            path,
            refName: initialBranch,
            newRefName: "contested",
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reachedAdd);
        yield* git(cwd, ["worktree", "add", "--", path, "contested"]);
        yield* writeTextFile(path, "owned-by-B.txt", "keep this work\n");
        yield* Fiber.interrupt(creator);
        assert.include(
          listedWorktreePaths(yield* git(cwd, ["worktree", "list", "--porcelain", "-z"])),
          NodePath.normalize(path),
        );
        assert.equal(yield* git(path, ["branch", "--show-current"]), "contested");
        assert.equal(
          yield* (yield* FileSystem.FileSystem).readFileString(
            NodePath.join(path, "owned-by-B.txt"),
          ),
          "keep this work\n",
        );
        const created = yield* driver.createWorktree({
          cwd,
          path: `${path}-retry`,
          refName: initialBranch,
          newRefName: "retry",
        });
        assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), "retry");
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
      }),
  );

  it.effect.each(["main", "linked"] as const)(
    "removes its worktree and branch when cancelled before the claim (%s)",
    (checkout) =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        const cwd =
          checkout === "main" ? repo : NodePath.join(yield* makeTmpDir("git-linked-"), "checkout");
        if (checkout === "linked") {
          yield* git(repo, ["config", "worktree.useRelativePaths", "true"]);
          yield* git(repo, ["worktree", "add", "--detach", cwd]);
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cancelled ü");
        const hookPath = path.join(repo, ".git/hooks/post-checkout");
        const connected = Promise.withResolvers<void>();
        const sockets = new Set<NodeNet.Socket>();
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeNet.createServer((socket) => {
              sockets.add(socket);
              // Killing the blocked checkout hook can reset its socket on Windows.
              socket.on("error", (error: NodeJS.ErrnoException) => {
                if (error.code !== "ECONNRESET") throw error;
              });
              connected.resolve();
            }),
          ),
          (server) =>
            Effect.sync(() => {
              for (const socket of sockets) socket.destroy();
              server.close();
            }),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", resolve);
            }),
        );
        const address = server.address();
        assert.isTrue(address !== null && typeof address !== "string");
        if (address === null || typeof address === "string") return;
        const gate = path.join(cwd, "hook-gate.cjs");
        yield* fs.writeFileString(
          gate,
          `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.on('connect', () => process.stderr.write('Updating files:  50% (1/1000)\\n')); s.resume();`,
        );
        yield* writeTextFile(
          repo,
          ".git/hooks/post-checkout",
          `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"\n`,
        );
        yield* fs.chmod(hookPath, 0o755);
        const hookStarted = yield* Deferred.make<void>();
        let claims = 0;
        const input = {
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "t3/cancel",
        };
        const worktrees = git(cwd, ["worktree", "list", "--porcelain", "-z"]);
        const worktreePaths = worktrees.pipe(Effect.map(listedWorktreePaths));

        const cancelled = yield* driver
          .createWorktree(input, {
            progress: {
              onCheckoutProgress: ({ total }) =>
                total === 1000 ? Deferred.succeed(hookStarted, undefined) : Effect.void,
              onWorktreeClaimed: () => Effect.sync(() => void claims++),
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(hookStarted);
        yield* Effect.promise(() => connected.promise);
        assert.include(yield* worktreePaths, NodePath.normalize(worktreePath));
        yield* Fiber.interrupt(cancelled);

        assert.equal(claims, 0);
        assert.notInclude(yield* worktreePaths, NodePath.normalize(worktreePath));
        assert.equal(yield* git(cwd, ["branch", "--list", "t3/cancel"]), "");
        assert.isFalse(yield* fs.exists(worktreePath));

        // A retry gets the same path and branch, and a claimed worktree outlives a later cancel.
        yield* fs.remove(hookPath);
        const claimed = yield* Deferred.make<void>();
        const retry = yield* driver
          .createWorktree(input, {
            progress: { onWorktreeClaimed: () => Deferred.succeed(claimed, undefined) },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(claimed);
        yield* Fiber.interrupt(retry);
        assert.include(yield* worktreePaths, NodePath.normalize(worktreePath));
        assert.notInclude(yield* worktrees, "locked");
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/cancel");
      }),
  );

  it.effect("uses parallel checkout without skipping filters or hooks", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["config", "filter.test.smudge", "sed s/original/filtered/g"]);
      yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=test\n");
      yield* writeTextFile(cwd, "asset.txt", "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "filtered asset"]);
      yield* writeTextFile(
        cwd,
        ".git/hooks/post-checkout",
        "#!/bin/sh\ngit config checkout.workers > checkout-workers\nexit 0\n",
      );
      yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "parallel");

      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/parallel",
        baseRefName: initialBranch,
      });

      assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
      assert.equal(yield* fs.readFileString(path.join(worktreePath, "checkout-workers")), "0\n");
      assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
      assert.equal(
        yield* git(worktreePath, ["rev-parse", "HEAD"]),
        yield* git(cwd, ["rev-parse", "HEAD"]),
      );
      assert.equal(
        yield* git(cwd, ["config", "branch.feature/parallel.t3-merge-base"]),
        initialBranch,
      );
      for (const [configured, expected] of [
        ["1", "1"],
        ["", "0"],
      ] as const) {
        yield* git(cwd, ["config", "checkout.workers", configured]);
        const configuredPath = path.join(yield* makeTmpDir("git-worktrees-"), "configured");
        yield* driver.createWorktree({
          cwd,
          path: configuredPath,
          refName: initialBranch,
          newRefName: `feature/configured-${expected}`,
        });
        assert.equal(
          yield* fs.readFileString(path.join(configuredPath, "checkout-workers")),
          `${expected}\n`,
        );
      }
      yield* writeTextFile(
        cwd,
        ".git/hooks/post-checkout",
        '#!/bin/sh\ngit worktree unlock "$PWD" 2>/dev/null || :\ngit worktree lock --reason user-kept "$PWD"\n',
      );
      const lockedPath = path.join(yield* makeTmpDir("git-worktrees-"), "hook-locked");
      yield* driver.createWorktree({
        cwd,
        path: lockedPath,
        refName: initialBranch,
        newRefName: "feature/hook-locked",
      });
      assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked user-kept");
    }),
  );

  it.effect("runs post-checkout hooks under the server's own locale", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const serverLocale = (yield* HostProcess.Environment).LC_ALL ?? "unset";
      const seenLocale = path.join(yield* makeTmpDir("git-hook-locale-"), "lc-all");
      yield* writeTextFile(
        cwd,
        "hooks/post-checkout",
        `#!/bin/sh\necho "\${LC_ALL-unset}" > '${seenLocale}'\n[ "\${LC_ALL-unset}" = '${serverLocale}' ]\n`,
      );
      yield* fs.chmod(path.join(cwd, "hooks/post-checkout"), 0o755);
      yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, "hooks")]);
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locale");

      const result = yield* driver
        .createWorktree({ cwd, path: worktreePath, refName: initialBranch, newRefName: "locale" })
        .pipe(Effect.result);

      assert.equal(
        (yield* fs.readFileString(seenLocale)).trim(),
        serverLocale,
        "post-checkout hook should see the server's LC_ALL",
      );
      assert.isTrue(Result.isSuccess(result), "worktree creation failed in the hook");
    }),
  );

  it.effect.each([false, true])(
    "creates the worktree when git worktree add writes over 1 MB (progress: %s)",
    (withProgress) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' x >&2\nexit 0\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "noisy");

        const result = yield* driver
          .createWorktree(
            { cwd, path: worktreePath, refName: initialBranch, newRefName: "t3/noisy" },
            withProgress ? { progress: { onCheckoutProgress: () => Effect.void } } : undefined,
          )
          .pipe(Effect.result);

        assert.isTrue(
          Result.isSuccess(result),
          Result.isFailure(result) ? result.failure.message : "",
        );
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
  );

  it.effect("returns the worktree when its index refresh fails", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      // Something else takes the new worktree's index lock as soon as its checkout ends.
      yield* writeTextFile(
        cwd,
        ".git/hooks/post-checkout",
        '#!/bin/sh\ntouch "$(git rev-parse --git-path index).lock"\n',
      );
      yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locked");

      const created = yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/locked",
      });

      assert.equal(created.worktree.path, worktreePath);
      const indexPath = path.resolve(
        worktreePath,
        yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
      );
      assert.isTrue(yield* fs.exists(`${indexPath}.lock`));
    }),
  );
  it.effect(
    "materializes a released family outside Git's registration lock and calls the checkout hook once",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=restore\n");
        yield* writeTextFile(cwd, "asset.txt", "original\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "filtered asset"]);
        yield* git(cwd, ["config", "filter.restore.clean", "sed s/filtered/original/g"]);
        yield* git(cwd, [
          "config",
          "filter.restore.smudge",
          'if test -e "$(git rev-parse --git-path locked)"; then echo locked > lock-during-filter; fi; sed s/original/filtered/g',
        ]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\nprintf "%s %s %s\\n" "$1" "$2" "$3" >> hook-input\n',
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-family-"), "restored");
        yield* driver.createWorktree(
          { cwd, path: worktreePath, refName: initialBranch, newRefName: "family" },
          { releasedFamily: true },
        );
        assert.isFalse(yield* fs.exists(path.join(worktreePath, "lock-during-filter")));
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        assert.equal(
          yield* fs.readFileString(path.join(worktreePath, "hook-input")),
          `${"0".repeat(head.length)} ${head} 1\n`,
        );
        assert.equal(yield* git(worktreePath, ["status", "--short", "--untracked-files=no"]), "");
      }),
  );
  it.effect(
    "keeps a family checkout hook pending on older Git and retains a real hook failure",
    () =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* existingWorkspacePath(yield* makeTmpDir());
        yield* git(repo, ["worktree", "add", "-b", "recover-hook", cwd, initialBranch]);
        const admin = yield* existingWorkspacePath(
          yield* git(cwd, ["rev-parse", "--absolute-git-dir"]),
        );
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const oldGit = (args: string[]) =>
          args[0] === "--list-cmds=builtins"
            ? Effect.succeed("checkout\r\nhook-helper\r\n")
            : Effect.fail(
                new GitCommandError({
                  operation: "test.familyCheckoutHook",
                  command: args.join(" "),
                  cwd,
                  detail: "git: 'hook' is not a git command",
                }),
              );
        yield* familyCheckoutHook(cwd, admin, head, "prepare", oldGit);
        const unavailable = yield* Effect.flip(
          familyCheckoutHook(cwd, admin, head, "finish", oldGit),
        );
        assert.isTrue(yield* fs.exists(path.join(admin, pendingFamilyCheckoutHook)));
        assert.isFalse(yield* fs.exists(path.join(admin, runningFamilyCheckoutHook)));
        assert.match(
          unavailable._tag === "GitCommandError" ? unavailable.detail : "",
          /built-in hook.*Git 2\.36/,
        );

        const hook = path.join(repo, ".git", "hooks", "post-checkout");
        yield* writeTextFile(
          repo,
          ".git/hooks/post-checkout",
          "#!/bin/sh\nprintf called >> hook-calls\nexit 19\n",
        );
        yield* fs.chmod(hook, 0o755);
        const currentGit = (args: string[]) =>
          driver
            .execute({ operation: "test.familyCheckoutHook", cwd, args })
            .pipe(Effect.map((result) => result.stdout));
        const firstRun = yield* Clock.currentTimeMillis;
        const finish = (sentAt?: number) =>
          familyCheckoutHook(cwd, admin, head, "finish", currentGit, sentAt);
        const failure = yield* Effect.flip(finish(firstRun));
        assert.include(failure.message, "19");
        assert.include(failure.message, path.join(admin, pendingFamilyCheckoutHook));
        assert.isTrue(yield* fs.exists(path.join(admin, pendingFamilyCheckoutHook)));
        assert.isFalse(yield* fs.exists(path.join(admin, runningFamilyCheckoutHook)));
        yield* fs.writeFileString(hook, "#!/bin/sh\nprintf recovered >> hook-calls\n");
        yield* Effect.flip(finish(firstRun));
        assert.equal(yield* fs.readFileString(path.join(cwd, "hook-calls")), "called");
        yield* Effect.flip(finish());
        const nextRun = (yield* Clock.currentTimeMillis) + 1;
        const recover = recoverInterruptedWorktree(cwd, repo, "recover-hook", {
          followUpAt: nextRun,
        });
        const trackedFile = path.join(cwd, (yield* git(cwd, ["ls-files"])).split("\n")[0]!);
        const original = yield* fs.readFileString(trackedFile);
        yield* fs.writeFileString(trackedFile, original + "local edit\n");
        yield* Effect.flip(recover);
        assert.equal(yield* fs.readFileString(path.join(cwd, "hook-calls")), "called");
        assert.equal(yield* fs.readFileString(trackedFile), original + "local edit\n");
        yield* fs.remove(trackedFile);
        const missing = yield* Effect.flip(recover);
        assert.include(missing.message, path.join(admin, pendingFamilyCheckoutHook));
        assert.isFalse(yield* fs.exists(trackedFile));
        assert.equal(yield* fs.readFileString(path.join(cwd, "hook-calls")), "called");
        yield* fs.writeFileString(trackedFile, original);
        yield* recover;
        yield* recover;
        assert.equal(yield* fs.readFileString(path.join(cwd, "hook-calls")), "calledrecovered");
        assert.isFalse(yield* fs.exists(path.join(admin, pendingFamilyCheckoutHook)));
        assert.isFalse(yield* fs.exists(path.join(admin, runningFamilyCheckoutHook)));

        yield* familyCheckoutHook(cwd, admin, head, "prepare", currentGit, firstRun);
        const interruptedGit = (args: string[]) =>
          args[0] !== "hook"
            ? currentGit(args)
            : Effect.fail(
                new GitCommandError({
                  operation: "test.familyCheckoutHook",
                  command: "git hook run",
                  cwd,
                  detail: "Git terminated while waiting for the hook",
                  exitCode: 143,
                }),
              );
        const interrupted = yield* Effect.flip(
          familyCheckoutHook(cwd, admin, head, "finish", interruptedGit, firstRun),
        );
        assert.include(interrupted.message, path.join(admin, runningFamilyCheckoutHook));
        yield* Effect.flip(recover);
        assert.isTrue(yield* fs.exists(path.join(admin, runningFamilyCheckoutHook)));
        assert.isFalse(yield* fs.exists(path.join(admin, pendingFamilyCheckoutHook)));
        assert.equal(yield* fs.readFileString(path.join(cwd, "hook-calls")), "calledrecovered");
      }),
  );
  it.effect("settles a family checkout hook record left by a stop between two record writes", () =>
    Effect.gen(function* () {
      const repo = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(repo);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* existingWorkspacePath(yield* makeTmpDir());
      yield* git(repo, ["worktree", "add", "-b", "settle-hook", cwd, initialBranch]);
      const admin = yield* existingWorkspacePath(
        yield* git(cwd, ["rev-parse", "--absolute-git-dir"]),
      );
      const head = yield* git(cwd, ["rev-parse", "HEAD"]);
      const contents = head + "\n" + cwd;
      const waiting = path.join(admin, pendingFamilyCheckoutHook);
      const running = path.join(admin, runningFamilyCheckoutHook);
      yield* writeTextFile(
        repo,
        ".git/hooks/post-checkout",
        "#!/bin/sh\nprintf ran >> hook-calls\n",
      );
      yield* fs.chmod(path.join(repo, ".git", "hooks", "post-checkout"), 0o755);
      const currentGit = (args: string[]) =>
        driver
          .execute({ operation: "test.familyCheckoutHook", cwd, args })
          .pipe(Effect.map((result) => result.stdout));
      const finish = (followUpAt?: number) =>
        familyCheckoutHook(cwd, admin, head, "finish", currentGit, followUpAt);
      const calls = () => fs.readFileString(path.join(cwd, "hook-calls"));

      yield* fs.writeFileString(waiting, contents);
      yield* fs.writeFileString(running, contents);
      yield* finish();
      assert.equal(yield* calls(), "ran");
      assert.isFalse(yield* fs.exists(waiting));
      assert.isFalse(yield* fs.exists(running));

      const failedAt = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(waiting, [contents, "7", String(failedAt)].join("\0"));
      yield* fs.writeFileString(running, contents);
      const failed = yield* Effect.flip(finish(failedAt));
      assert.include(failed.message, "exited with 7");
      assert.isFalse(yield* fs.exists(running));
      assert.equal(yield* calls(), "ran");
      yield* finish(failedAt + 1);
      assert.equal(yield* calls(), "ranran");
      assert.isFalse(yield* fs.exists(waiting));

      for (const [pending, active, record] of [
        [contents + "\0x", contents, waiting],
        [contents, contents + "x", running],
      ] as const) {
        yield* fs.writeFileString(waiting, pending);
        yield* fs.writeFileString(running, active);
        const changed = yield* Effect.flip(finish(failedAt + 1));
        assert.include(changed.message, `record changed at ${record}`);
        assert.equal(yield* fs.readFileString(running), active);
        assert.equal(yield* fs.readFileString(waiting), pending);
      }
      assert.equal(yield* calls(), "ranran");
    }),
  );
  it.effect(
    "keeps explicit worktree locks, index writers and interrupted hooks during family recovery",
    () =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const checkout = path.join(yield* fs.realPath(yield* makeTmpDir("git-family-")), "restore");
        yield* git(repo, [
          "worktree",
          "add",
          "--no-checkout",
          "-b",
          "family",
          checkout,
          initialBranch,
        ]);
        const admin = yield* git(checkout, ["rev-parse", "--absolute-git-dir"]);
        const recover = recoverInterruptedWorktree(checkout, repo, "family");
        for (const reason of ["operator's explicit lock", "initializing"]) {
          yield* git(repo, ["worktree", "lock", "--reason", reason, "--", checkout]);
          assert.isTrue(Result.isFailure(yield* Effect.result(recover)));
          assert.equal(yield* fs.readFileString(path.join(admin, "locked")), reason + "\n");
          yield* git(repo, ["worktree", "unlock", "--", checkout]);
        }
        for (const name of ["index.lock", runningFamilyCheckoutHook]) {
          const file = path.join(admin, name);
          yield* fs.writeFileString(file, "writer evidence");
          assert.isTrue(Result.isFailure(yield* Effect.result(recover)));
          assert.equal(yield* fs.readFileString(file), "writer evidence");
          assert.isFalse(yield* fs.exists(path.join(admin, "index")));
          yield* fs.remove(file);
        }
        yield* writeTextFile(
          repo,
          ".git/hooks/post-checkout",
          "#!/bin/sh\nprintf called >> hook-called\n",
        );
        yield* fs.chmod(path.join(repo, ".git/hooks/post-checkout"), 0o755);
        yield* recover;
        yield* recover;
        assert.equal(yield* fs.readFileString(path.join(checkout, "hook-called")), "called");
      }),
  );
  it.effect.each(["commit", "short-commit", "tag", "revision", "merge-base"] as const)(
    "creates a worktree from a %s without recording it as a PR base",
    (kind) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["tag", "v1"]);
        const next = yield* git(cwd, ["commit-tree", "-m", "next", "-p", "HEAD", "HEAD^{tree}"]);
        const baseRef =
          kind === "merge-base"
            ? `${next}...`
            : kind === "commit"
              ? commit
              : kind === "short-commit"
                ? commit.slice(0, 12)
                : kind === "tag"
                  ? "v1"
                  : "HEAD~0";
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "revision");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: baseRef,
          newRefName: "feature/revision",
          baseRefName: baseRef,
        });

        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), commit);
        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/revision.t3-merge-base"),
          null,
        );
      }),
  );

  it.effect("explains a new branch that collides with an existing branch namespace", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "werkstatt"]);
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const error = yield* driver
        .createWorktree({
          cwd,
          path: path.join(yield* makeTmpDir("git-worktrees-"), "conflict"),
          refName: initialBranch,
          newRefName: "werkstatt/baseline",
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "GitCommandError");
      assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
      assert.equal(error.reason, "ref_name_conflict");
    }),
  );

  it.effect("removes the new branch when the worktree cannot be added", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const path = yield* Path.Path;
      const occupiedPath = yield* makeTmpDir("git-worktrees-");
      yield* writeTextFile(occupiedPath, "existing.txt", "occupied\n");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const failed = yield* driver
        .createWorktree({
          cwd,
          path: occupiedPath,
          refName: initialBranch,
          newRefName: "t3/collide",
        })
        .pipe(Effect.result);

      assert.isTrue(Result.isFailure(failed));
      assert.equal(yield* git(cwd, ["branch", "--list", "t3/collide"]), "");
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "retry");
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "t3/collide",
      });
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/collide");
    }),
  );

  it.effect("creates parallel worktrees in one repository without racing on its config", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", initialBranch]);
      const path = yield* Path.Path;
      const worktrees = yield* makeTmpDir("git-worktrees-");

      // Git has no lock timeout for .git/config, which every worktree shares: a writer that
      // overlaps another fails, and a branch can then be left without its worktree.
      let configWriters = 0;
      let peakConfigWriters = 0;
      let unreadableConfigs = 0;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const countingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          const writesConfig =
            (args.includes("worktree") && args.includes("add") && args.includes("-b")) ||
            (args[0] === "branch" &&
              (args[1] === "-m" || args[1]?.startsWith("--set-upstream-to"))) ||
            (args[0] === "config" && !args[1]?.startsWith("-"));
          if (!writesConfig) return yield* delegate.spawn(command);
          // On Windows, reading .git/config while another Git replaces it kills the command.
          if (unreadableConfigs === 0) {
            unreadableConfigs += 1;
            return makeUnreadableConfigHandle();
          }
          configWriters += 1;
          peakConfigWriters = Math.max(peakConfigWriters, configWriters);
          const handle = yield* delegate.spawn(command);
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(
              Effect.ensuring(Effect.sync(() => (configWriters -= 1))),
            ),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
        Effect.provide(layerServerConfig),
      );
      // Three overlapping writers prove the lock; each is serialized, so more only slow Windows CI.
      const branches = Array.from({ length: 3 }, (_, index) => `feature/parallel-${index}`);

      yield* Effect.forEach(
        branches,
        (branch) =>
          driver.createWorktree({
            cwd,
            path: path.join(worktrees, branch.replace("/", "-")),
            refName: `origin/${initialBranch}`,
            newRefName: branch,
            baseRefName: `origin/${initialBranch}`,
          }),
        { concurrency: "unbounded" },
      );
      // Launches rename their temporary branch from inside the new worktree.
      yield* Effect.forEach(
        branches,
        (branch) =>
          driver.renameBranch({
            cwd: path.join(worktrees, branch.replace("/", "-")),
            oldBranch: branch,
            newBranch: `${branch}-renamed`,
            exactName: true,
          }),
        { concurrency: "unbounded" },
      );

      assert.equal(unreadableConfigs, 1);
      assert.equal(peakConfigWriters, 1);
      for (const branch of branches) {
        const renamed = `${branch}-renamed`;
        assert.equal(yield* git(cwd, ["config", `branch.${renamed}.remote`]), "origin");
        assert.equal(
          yield* git(cwd, ["config", `branch.${renamed}.t3-merge-base-ref`]),
          `refs/remotes/origin/${initialBranch}`,
        );
      }
    }),
  );

  it.effect("gives parallel renames to one generated name distinct branches", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const path = yield* Path.Path;
      const worktrees = yield* makeTmpDir("git-worktrees-");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      // A multi-model send launches one worktree per model with the same message, so their
      // generated names often match and the renames can land together.
      const temporaryBranches = ["t3/aaaa1111", "t3/bbbb2222", "t3/cccc3333"];
      yield* Effect.forEach(temporaryBranches, (branch) =>
        driver.createWorktree({
          cwd,
          path: path.join(worktrees, branch.replace("/", "-")),
          refName: initialBranch,
          newRefName: branch,
        }),
      );

      const renamed = yield* Effect.forEach(
        temporaryBranches,
        (branch) =>
          driver.renameBranch({
            cwd: path.join(worktrees, branch.replace("/", "-")),
            oldBranch: branch,
            newBranch: "feat/add-search",
          }),
        { concurrency: "unbounded" },
      );

      assert.deepStrictEqual(renamed.map((result) => result.branch).toSorted(), [
        "feat/add-search",
        "feat/add-search-1",
        "feat/add-search-2",
      ]);
    }),
  );

  const siblingRegistrationFailure = (commonDir: string) =>
    "Preparing worktree (checking out 'feature/racing')\n" +
    `fatal: failed to read ${commonDir}: Undefined error: 0`;

  const isWorktreeAdd = (args: ReadonlyArray<string>) =>
    args.includes("worktree") && args.includes("add") && !args.includes("-h");

  // Raced adds on one repository fail at random; each case fails its first attempts on purpose.
  const failFirst = (
    failures: number,
    matches: (args: ReadonlyArray<string>) => boolean,
    stderr: string,
    beforeFailing: Effect.Effect<void> = Effect.void,
  ) =>
    Effect.gen(function* () {
      const spawned = yield* Ref.make(0);
      const commands: Array<ReadonlyArray<string>> = [];
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        const args = command.args.map((arg) =>
          typeof arg === "string" ? arg : Redacted.value(arg),
        );
        commands.push(args);
        if (!matches(args)) return delegate.spawn(command);
        return Ref.updateAndGet(spawned, (count) => count + 1).pipe(
          Effect.flatMap((count) => {
            if (count > failures) return delegate.spawn(command);
            writeTrace(command);
            return beforeFailing.pipe(Effect.as(makeFailedGitHandle(stderr)));
          }),
        );
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const worktreeAdds = () => commands.filter(isWorktreeAdd);
      return { driver, spawned, worktreeAdds };
    });
  const raceOnce = (
    matches: (args: ReadonlyArray<string>) => boolean,
    stderr: string,
    beforeFailing?: Effect.Effect<void>,
  ) => failFirst(1, matches, stderr, beforeFailing);
  /** Git commands of another program, for `beforeFailing`: they run outside the raced driver. */
  const someoneRuns = Effect.fn(function* (cwd: string, ...commands: Array<Array<string>>) {
    const someone = yield* GitVcsDriver.GitVcsDriver;
    return Effect.forEach(commands, (args) => git(cwd, args), { discard: true }).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, someone),
      Effect.orDie,
    );
  });

  it.effect.each(["No space left on device", "There is not enough space on the disk.", "ENOSPC"])(
    "reports a full volume when git worktree add fails with %s",
    (reason) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const { driver, spawned } = yield* raceOnce(
          isWorktreeAdd,
          `error: unable to write file private-name: ${reason}\nfatal: Could not reset index file to revision 'HEAD'.`,
        );
        const error = yield* driver
          .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/full" })
          .pipe(Effect.flip);

        assert.equal(yield* Ref.get(spawned), 1);
        assert.deepInclude(error, { reason: "disk_full", exitCode: 128 });
        assert.match(error.message, /the worktree volume.*out of space/i);
        assert.equal(
          gitErrorLines(`error: unable to write file private-name: ${reason}`),
          "error: No space left on device",
        );
        assert.notInclude(error.message, "message withheld");
        assert.notInclude(yield* encodeGitCommandError(error), "private-name");
        assert.notInclude(yield* git(cwd, ["branch", "--list"]), "feature/full");
      }),
  );

  it.effect.each([
    "ref",
    "metadata",
    "checkout",
    "relative metadata",
    "relative Windows metadata",
  ] as const)(
    "keeps a late disk error after worktree stderr truncation without quoting filenames (%s)",
    (failure) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const diagnostic = {
          ref: "cannot lock ref 'refs/heads/private-name'",
          metadata: `cannot mkdir ${cwd}/.git/worktrees/private-name`,
          checkout: `cannot mkdir '${cwd}/checkout/private-name'`,
          "relative metadata":
            "could not create leading directories of '.git/worktrees/private-name'",
          "relative Windows metadata":
            "could not create leading directories of '.git\\worktrees\\private-name'",
        }[failure];
        const { driver } = yield* raceOnce(
          isWorktreeAdd,
          "x".repeat(1_000_100) + `\nfatal: ${diagnostic}: No space left on device\n`,
        );
        const error = yield* driver
          .createWorktree({
            cwd,
            path: cwd + "/checkout",
            refName: initialBranch,
            newRefName: "feature/late",
          })
          .pipe(Effect.flip);
        assert.equal(error.reason, "disk_full");
        assert.match(
          error.message,
          failure === "checkout"
            ? /the worktree volume.*out of space/i
            : /repository volume.*out of space/i,
        );
        assert.notInclude(error.message, "message withheld");
        assert.notInclude(yield* encodeGitCommandError(error), "private-name");
      }),
  );

  const failedReset = "fatal: Could not reset index file to revision 'HEAD'.";

  it.effect.each([
    {
      name: "repeats and names a failure",
      printed: "fatal: Could not write new index file.",
      adds: 2,
      said: "Git said: fatal: Could not write new index file.",
    },
    {
      name: "does not repeat a known failure",
      printed: "fatal: 'feature/late' is already checked out at '/elsewhere'",
      adds: 1,
      said: "(branch_checked_out_in_worktree)",
    },
  ])("$name that Git printed past the stored output", ({ printed, adds, said }) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      // Two and four bytes a character, one of them cut in two by the 1,000,000 byte limit.
      const stderr = `x${"é".repeat(400_000)}${"😀".repeat(60_000)}\r${printed}\n`;
      const { driver, worktreeAdds } = yield* failFirst(2, isWorktreeAdd, stderr);
      const { logger, warnings } = collectWarnings();

      const error = yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/late" })
        .pipe(Effect.flip, Effect.provide(Logger.layer([logger])));

      assert.equal(worktreeAdds().length, adds);
      assert.include(error.message, said);
      assert.equal(error.stderrLength, stderr.length);
      const logged = JSON.stringify(warnings);
      if (adds === 2) {
        assert.include(logged, said);
        assert.include(logged, `"stderrLength":${stderr.length}`);
      }
    }),
  );

  it.effect.each(["a new branch", "an existing branch"] as const)(
    "repeats a worktree add of %s once when it failed for an unknown reason and left nothing",
    (branch) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        if (branch === "an existing branch") yield* git(cwd, ["branch", "feature/one-off"]);
        const { driver, worktreeAdds } = yield* raceOnce(isWorktreeAdd, failedReset);
        const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "one-off");
        const { logger, warnings } = collectWarnings();

        yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            ...(branch === "a new branch"
              ? { refName: initialBranch, newRefName: "feature/one-off" }
              : { refName: "feature/one-off" }),
          })
          .pipe(Effect.provide(Logger.layer([logger])));

        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/one-off");
        assert.deepEqual(
          worktreeAdds().map((args) => args.slice(0, 2)),
          [
            ["-c", "checkout.workers=0"],
            ["-c", "checkout.workers=1"],
          ],
        );
        // The repeat hides the failure from everyone, so the log is the only place that counts it.
        assert.equal(warnings.length, 1);
        const logged = JSON.stringify(warnings);
        assert.include(logged, "fatal: Could not reset index file to revision '…'.");
        assert.include(logged, `"stderrLength":${failedReset.length}`);
        for (const value of [cwd, worktreePath, "one-off"]) assert.notInclude(logged, value);
      }),
  );

  it.effect("reports a worktree add that fails for an unknown reason twice", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const { driver, worktreeAdds } = yield* failFirst(2, isWorktreeAdd, failedReset);

      const error = yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/broken" })
        .pipe(Effect.flip);

      assert.equal(worktreeAdds().length, 2);
      assert.deepInclude(error, {
        operation: "GitVcsDriver.createWorktree",
        detail: "git worktree add failed",
        exitCode: 128,
      });
      assert.notInclude(yield* git(cwd, ["branch", "--list"]), "feature/broken");
    }),
  );

  it.effect.each([
    ["the failed add left its folder", "folder"],
    ["the new branch could not be deleted", "branch"],
    ["Git gave a known reason", "reason"],
    ["the add worked and its sparse checkout failed", "sparse"],
    ["Git could not be started", "spawn"],
  ] as const)("does not repeat a worktree add when %s", ([, left]) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      if (left === "sparse") {
        yield* writeTextFile(cwd, "patterns.txt", "/*\n");
        yield* writeTextFile(cwd, "t3.json", `{ "worktreeSparsePatternsPath": "patterns.txt" }`);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "sparse patterns"]);
      }
      const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "kept");
      const { driver, worktreeAdds } = yield* failFirst(
        // The first failure is the add's own; the second is the branch delete that follows it.
        left === "branch" ? 2 : 1,
        (args) =>
          left === "sparse"
            ? args[0] === "sparse-checkout"
            : isWorktreeAdd(args) || (left === "branch" && args[0] === "update-ref"),
        left === "reason"
          ? "fatal: 'feature/kept' is already checked out at '/elsewhere'"
          : failedReset,
        left === "folder"
          ? Effect.sync(() => NodeFS.mkdirSync(worktreePath))
          : left === "spawn"
            ? Effect.die(new Error("spawn E2BIG"))
            : Effect.void,
      );

      const error = yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/kept",
        })
        .pipe(Effect.flip);

      assert.equal(worktreeAdds().length, 1);
      if (left === "sparse")
        assert.include(error.message, "fatal: Could not reset index file to revision '…'.");
    }),
  );

  it.effect.each(["made another branch of that name", "checked the branch out"] as const)(
    "keeps the new branch of a failed worktree add when someone %s meanwhile",
    (change) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const other = yield* git(cwd, ["commit-tree", "-m", "other", "-p", "HEAD", "HEAD^{tree}"]);
        const elsewhere = NodePath.join(yield* makeTmpDir("git-worktrees-"), "elsewhere");
        const commands =
          change === "checked the branch out"
            ? [["worktree", "add", elsewhere, "feature/shared"]]
            : [
                ["branch", "-m", "feature/shared", "feature/renamed"],
                ["branch", "feature/shared", other],
              ];
        const { driver, worktreeAdds } = yield* raceOnce(
          isWorktreeAdd,
          failedReset,
          yield* someoneRuns(cwd, ...commands),
        );

        yield* driver
          .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/shared" })
          .pipe(Effect.flip);

        assert.equal(worktreeAdds().length, 1);
        assert.equal(
          yield* git(cwd, ["rev-parse", "refs/heads/feature/shared"]),
          change === "checked the branch out" ? yield* git(cwd, ["rev-parse", "HEAD"]) : other,
        );
      }),
  );

  it.effect.each([
    "origin/feature/base",
    "feature/base",
    "-",
    "HEAD",
    "HEAD...origin/feature/base",
    "...origin/feature/base",
    "elsewhere...",
  ])(
    "leaves neither the new branch nor its upstream when a worktree from %s cannot be added",
    (refName) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "elsewhere"]);
        yield* git(cwd, ["remote", "add", "origin", cwd]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/base", "HEAD"]);
        const next = yield* git(cwd, ["commit-tree", "-m", "next", "-p", "HEAD", "HEAD^{tree}"]);
        const { driver, worktreeAdds } = yield* failFirst(
          2,
          isWorktreeAdd,
          failedReset,
          // A fetch in between moves the start point, but not the commit the repeat starts at.
          yield* someoneRuns(cwd, ["update-ref", "refs/remotes/origin/feature/base", next]),
        );

        yield* driver
          .createWorktree({
            cwd,
            path: null,
            refName,
            newRefName: "feature/tracked",
          })
          .pipe(Effect.flip);

        assert.equal(worktreeAdds().length, 2);
        assert.equal(yield* git(cwd, ["branch", "--list", "feature/tracked"]), "");
        assert.notInclude(yield* git(cwd, ["config", "--list"]), "branch.feature/tracked");
      }),
  );

  it.effect.each([
    {
      name: "puts back the settings its new branch had before",
      before: ["remote=fork", "merge=refs/heads/old", "rebase=false", "description=mine"],
      meanwhile: [],
      after: ["remote=fork", "merge=refs/heads/old", "rebase=false", "description=mine"],
    },
    {
      name: "keeps a setting its new branch was given meanwhile",
      before: [],
      meanwhile: ["pushRemote=fork", "description=theirs", "rebase=merges"],
      after: ["pushremote=fork", "description=theirs", "rebase=merges"],
    },
    {
      name: "keeps another upstream its new branch was given meanwhile",
      before: [],
      meanwhile: ["remote=fork", "merge=refs/heads/theirs"],
      after: ["remote=fork", "merge=refs/heads/theirs", "rebase=true"],
    },
  ])("a worktree that cannot be added $name", ({ before, meanwhile, after }) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const branch = "feature/set+up";
      const setAll = (settings: ReadonlyArray<string>) =>
        settings.map((setting) => {
          const [name = "", value = ""] = setting.split("=");
          return ["config", `branch.${branch}.${name}`, value];
        });
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["remote", "add", "fork", cwd]);
      yield* git(cwd, ["config", "branch.autoSetupRebase", "always"]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/c++", "HEAD"]);
      for (const command of setAll(before)) yield* git(cwd, command);
      const { driver, worktreeAdds } = yield* failFirst(
        2,
        isWorktreeAdd,
        failedReset,
        yield* someoneRuns(cwd, ...setAll(meanwhile)),
      );

      yield* driver
        .createWorktree({
          cwd,
          path: null,
          refName: "origin/feature/c++",
          newRefName: branch,
        })
        .pipe(Effect.flip);

      assert.equal(worktreeAdds().length, 2);
      assert.equal(yield* git(cwd, ["branch", "--list", branch]), "");
      const settings = (yield* git(cwd, ["config", "--local", "--list"])).split("\n");
      assert.sameMembers(
        settings.flatMap((line) =>
          line.startsWith(`branch.${branch}.`) ? [line.slice(`branch.${branch}.`.length)] : [],
        ),
        after,
      );
    }),
  );

  it.effect("shows the checkout of a new worktree the upstream of its branch", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/base", "HEAD"]);
      const seen = NodePath.join(yield* makeTmpDir("git-hooks-"), "seen");
      yield* writeTextFile(
        cwd,
        ".git/hooks/post-checkout",
        `#!/bin/sh\ngit config branch.feature/lfs.remote > '${seen.replaceAll("\\", "/")}'\n`,
      );
      NodeFS.chmodSync(NodePath.join(cwd, ".git/hooks/post-checkout"), 0o755);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      yield* driver.createWorktree({
        cwd,
        path: null,
        refName: "origin/feature/base",
        newRefName: "feature/lfs",
      });

      assert.equal(NodeFS.readFileSync(seen, "utf8").trim(), "origin");
    }),
  );

  it.effect("makes no branch when the start point cannot be looked up", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const { driver, spawned, worktreeAdds } = yield* raceOnce(
        (args) => args[0] === "merge-base",
        failedReset,
      );

      const error = yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/unread" })
        .pipe(Effect.flip);

      assert.equal(yield* Ref.get(spawned), 1);
      assert.equal(worktreeAdds().length, 0);
      assert.include(error.message, "fatal: Could not reset index file to revision '…'.");
      assert.equal(yield* git(cwd, ["branch", "--list", "feature/unread"]), "");
    }),
  );

  it.effect("makes no branch from two commits that have two merge bases", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const commit = (message: string, ...parents: Array<string>) =>
        git(cwd, [
          "commit-tree",
          "-m",
          message,
          ...parents.flatMap((parent) => ["-p", parent]),
          "HEAD^{tree}",
        ]);
      const [left, right] = [yield* commit("left", "HEAD"), yield* commit("right", "HEAD")];
      const refName = `${yield* commit("one", left, right)}...${yield* commit("two", right, left)}`;
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const error = yield* driver
        .createWorktree({ cwd, path: null, refName, newRefName: "feature/two-bases" })
        .pipe(Effect.flip);

      assert.equal(error.reason, "ref_not_found");
      assert.equal(yield* git(cwd, ["branch", "--list", "feature/two-bases"]), "");
    }),
  );

  it.effect.each([
    { existed: false, reason: "an unknown reason", printed: failedReset },
    { existed: false, reason: "a replaced config", printed: unreadableConfigMessage },
    { existed: true, reason: "an unknown reason", printed: failedReset },
    { existed: true, reason: "a replaced config", printed: unreadableConfigMessage },
  ])(
    "a worktree add of a remote branch that failed for $reason, local branch there before: $existed",
    ({ existed, printed }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", cwd]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/remote", "HEAD"]);
        const makeBranch = ["branch", "feature/remote", "origin/feature/remote"];
        if (existed) yield* git(cwd, makeBranch);
        // As Git does for a name that only the remote has.
        const { driver, worktreeAdds } = yield* raceOnce(
          isWorktreeAdd,
          printed,
          existed ? Effect.void : yield* someoneRuns(cwd, makeBranch),
        );

        const outcome = yield* driver
          .createWorktree({ cwd, path: null, refName: "feature/remote" })
          .pipe(Effect.result);

        assert.equal(Result.isSuccess(outcome), existed);
        assert.equal(worktreeAdds().length, existed ? 2 : 1);
        assert.equal(
          yield* git(cwd, ["branch", "--list", "--format=%(refname:short)", "feature/remote"]),
          "feature/remote",
        );
      }),
  );

  // The filter fails for good, so each start of Git leaves one line in `runs`.
  const addFailingFilter = Effect.fn(function* (cwd: string) {
    const runs = NodePath.join(yield* makeTmpDir("git-filter-"), "runs");
    yield* writeTextFile(cwd, ".gitattributes", "filtered.txt filter=failing\n");
    yield* writeTextFile(cwd, "filtered.txt", "text\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "a filtered file"]);
    const smudge = `echo run >> '${runs.replaceAll("\\", "/")}'; exit 1`;
    yield* git(cwd, ["config", "filter.failing.smudge", smudge]);
    yield* git(cwd, ["config", "filter.failing.required", "true"]);
    return () => NodeFS.readFileSync(runs, "utf8");
  });

  it.effect("does not repeat a failed worktree add that made a local branch of a remote one", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const filterRuns = yield* addFailingFilter(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/remote", "HEAD"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "remote");

      yield* driver
        .createWorktree({ cwd, path: worktreePath, refName: "feature/remote" })
        .pipe(Effect.flip);

      assert.isFalse(NodeFS.existsSync(worktreePath));
      assert.equal(filterRuns(), "run\n");
    }),
  );

  it.effect("does not repeat a worktree add that failed after a file system monitor ran", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const filterRuns = yield* addFailingFilter(cwd);
      const monitor = NodePath.join(yield* makeTmpDir("git-hooks-"), "monitor");
      NodeFS.writeFileSync(
        monitor,
        `#!/bin/sh\necho '${unreadableConfigMessage}' >&2\nexit 128\n`,
        {
          mode: 0o755,
        },
      );
      yield* git(cwd, ["config", "core.fsmonitorHookVersion", "2"]);
      yield* git(cwd, ["config", "core.fsmonitor", monitor.replaceAll("\\", "/")]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const error = yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/monitor" })
        .pipe(Effect.flip);

      assert.equal(error.reason, "config_unreadable");
      assert.equal(filterRuns(), "run\n");
    }),
  );

  const addRefHook = Effect.fn(function* (cwd: string, committed: string) {
    yield* writeTextFile(
      cwd,
      ".git/hooks/reference-transaction",
      `#!/bin/sh\n[ "$1" = committed ] || exit 0\n${committed}\n`,
    );
    NodeFS.chmodSync(NodePath.join(cwd, ".git/hooks/reference-transaction"), 0o755);
  });

  it.effect.each([
    ["on the first try", 0],
    ["on the repeat", 1],
  ] as const)(
    "creates a worktree whose new branch started a hook that prints a lot, %s",
    ([, failures]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* addRefHook(cwd, "head -c 1200000 /dev/zero | tr '\\0' x >&2");
        const { driver, worktreeAdds } = yield* failFirst(failures, isWorktreeAdd, failedReset);

        const { worktree } = yield* driver.createWorktree({
          cwd,
          path: null,
          refName: initialBranch,
          newRefName: "feature/loud",
        });

        assert.equal(worktreeAdds().length, failures + 1);
        assert.equal(yield* git(worktree.path, ["branch", "--show-current"]), "feature/loud");
      }),
  );

  it.effect("says that a hook refused the new branch, however much the hook printed", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* writeTextFile(
        cwd,
        ".git/hooks/reference-transaction",
        "#!/bin/sh\nhead -c 1200000 /dev/zero | tr '\\0' x >&2\necho >&2\nexit 1\n",
      );
      NodeFS.chmodSync(NodePath.join(cwd, ".git/hooks/reference-transaction"), 0o755);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const error = yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/refused" })
        .pipe(Effect.flip);

      assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
      assert.match(error.message, /Git said: fatal: .*hook/);
    }),
  );

  it.effect.skipIf(isWindowsHost)(
    "removes a new branch that Git had written when it was killed",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const written = NodePath.join(cwd, "written");
        yield* addRefHook(
          cwd,
          `grep -v ' ${"0".repeat(40)} ' | grep -q ' refs/heads/feature/killed$' || exit 0\n` +
            `git rev-parse refs/heads/feature/killed > '${written}'\nkill -9 $PPID`,
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/killed" })
          .pipe(Effect.flip);

        assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
        assert.equal(
          NodeFS.readFileSync(written, "utf8").trim(),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(yield* git(cwd, ["branch", "--list", "feature/killed"]), "");
      }),
  );

  it.effect("keeps a branch that was there before the Git that was to make it was killed", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "feature/mine"]);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let killed = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        ChildProcess.isStandardCommand(command) && command.args.includes("--no-track")
          ? Effect.sync(() => {
              killed += 1;
              return ChildProcessSpawner.makeHandle({
                ...makeFailedGitHandle(""),
                exitCode: Effect.die(new Error("killed")),
              });
            })
          : delegate.spawn(command),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );

      yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/mine" })
        .pipe(Effect.exit);

      assert.equal(killed, 1);
      assert.include(yield* git(cwd, ["branch", "--list"]), "feature/mine");
    }),
  );

  it.effect.each([
    { name: "was there before Git could not be started to make it", made: 0, startFails: 1 },
    { name: "someone else made just before", made: 1, startFails: 0 },
    { name: "someone else made just before Git could not be started", made: 1, startFails: 1 },
    { name: "someone else made before Git could not be started again", made: 2, startFails: 2 },
  ])("keeps a branch that $name", ({ made, startFails }) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const makeBranch = ["branch", "feature/mine"];
      if (made === 0) yield* git(cwd, makeBranch);
      const someoneMakesBranch = yield* someoneRuns(cwd, makeBranch);
      let starts = 0;
      const { driver, spawned } = yield* failFirst(
        Math.max(made, startFails),
        (args) => args[0] === "branch" && args.includes("--no-track"),
        // The first start dies in a clash that is repeated, unless it is the only one.
        startFails === 2
          ? `${unreadableConfigMessage}\n`
          : "fatal: a branch named 'feature/mine' already exists",
        Effect.suspend(() => {
          starts += 1;
          return Effect.andThen(
            starts === made ? someoneMakesBranch : Effect.void,
            starts === startFails ? Effect.die(new Error("spawn E2BIG")) : Effect.void,
          );
        }),
      );

      yield* driver
        .createWorktree({ cwd, path: null, refName: initialBranch, newRefName: "feature/mine" })
        .pipe(Effect.exit);

      assert.equal(yield* Ref.get(spawned), Math.max(made, startFails));
      assert.include(yield* git(cwd, ["branch", "--list"]), "feature/mine");
    }),
  );

  it.effect.each([
    {
      name: "the start point is read",
      failures: 0,
      nth: 1,
      pauseAt: "rev-parse --verify --quiet --symbolic-full-name origin/feature/base",
    },
    {
      name: "the base is read",
      failures: 0,
      nth: 1,
      pauseAt: "rev-parse --symbolic-full-name --verify --end-of-options feature/base",
    },
    {
      name: "the first try sets its upstream",
      failures: 0,
      nth: 1,
      pauseAt: "config --local --null --list",
    },
    {
      name: "the repeat sets its upstream",
      failures: 1,
      nth: 2,
      pauseAt: "config --local --null --list",
    },
  ])("leaves no new branch when cancelled while $name", ({ failures, nth, pauseAt }) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "feature/base"]);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/feature/base", "HEAD"]);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let seen = 0;
      const pausing = ChildProcessSpawner.make((spawned) => {
        const isPauseCommand =
          ChildProcess.isStandardCommand(spawned) && spawned.args.map(String).join(" ") === pauseAt;
        if (!isPauseCommand || ++seen !== nth) return delegate.spawn(spawned);
        return Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.andThen(delegate.spawn(spawned)),
        );
      });
      const { driver, worktreeAdds } = yield* failFirst(failures, isWorktreeAdd, failedReset).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, pausing),
      );

      const creation = yield* driver
        .createWorktree({
          cwd,
          path: null,
          refName: "origin/feature/base",
          newRefName: "feature/cancelled",
          baseRefName: "feature/base",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      const cancel = yield* Fiber.interrupt(creation).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(cancel);

      assert.equal(worktreeAdds().length, failures);
      assert.notInclude(yield* git(cwd, ["branch", "--list"]), "feature/cancelled");
      assert.notInclude(yield* git(cwd, ["config", "--list"]), "branch.feature/cancelled");
    }),
  );

  it.effect.each([
    ["repeats a worktree add whose child died reading a config another git was replacing", "\n"],
    [
      "does not repeat a worktree add whose hook printed that after a progress update",
      "\nHook progress 25%\r",
    ],
  ] as const)("%s", ([, separator]) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "config");
      const leavesFolder = separator !== "\n";
      const { driver, worktreeAdds } = yield* raceOnce(
        isWorktreeAdd,
        `Preparing worktree (checking out 'feature/config')${separator}${unreadableConfigMessage}`,
        leavesFolder ? Effect.sync(() => NodeFS.mkdirSync(worktreePath)) : Effect.void,
      );

      const outcome = yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/config",
        })
        .pipe(Effect.result);

      assert.equal(worktreeAdds().length, leavesFolder ? 1 : 2);
      assert.equal(
        Result.isFailure(outcome) ? outcome.failure.reason : "created",
        leavesFolder ? "config_unreadable" : "created",
      );
    }),
  );

  it.effect.each([
    ["the config another git was replacing", "config_unreadable", unreadableConfigMessage],
    [
      "a sibling Git was still registering",
      "worktree_registration_incomplete",
      siblingRegistrationFailure(".git/worktrees/sibling/commondir"),
    ],
  ] as const)(
    "does not repeat a worktree add Git took back after its hook died on %s",
    (testCase) =>
      Effect.gen(function* () {
        const [, reason, message] = testCase;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const ran = NodePath.join(cwd, "ran");
        const hook = NodePath.join(cwd, ".git", "hooks", "reference-transaction");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        // Lets the new branch through and refuses the HEAD of the new worktree.
        NodeFS.writeFileSync(
          hook,
          `#!/bin/sh\n[ "$1" = prepared ] && grep -q ' HEAD$' || exit 0\n` +
            `echo ran >> '${ran}'\necho '${message}' >&2\nexit 128\n`,
          { mode: 0o755 },
        );
        const { driver, worktreeAdds } = yield* failFirst(0, isWorktreeAdd, "");
        const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "refused");

        const error = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/refused",
          })
          .pipe(Effect.flip);

        assert.equal(error.reason, reason);
        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.equal(worktreeAdds().length, 1);
        assert.equal(NodeFS.readFileSync(ran, "utf8"), "ran\n");
      }),
  );

  it.effect("does not repeat a worktree add whose post-checkout hook failed", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, ".git/hooks/post-checkout", "#!/bin/sh\nexit 1\n");
      NodeFS.chmodSync(NodePath.join(cwd, ".git/hooks/post-checkout"), 0o755);
      const { driver, worktreeAdds } = yield* failFirst(0, isWorktreeAdd, "");
      const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "hook");

      yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/hook",
        })
        .pipe(Effect.flip);

      assert.equal(worktreeAdds().length, 1);
      // Git keeps such a worktree, so its branch stays too.
      assert.equal(yield* git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]), "feature/hook");
    }),
  );

  // Root writes into a read-only folder, so the failure only exists for other users.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "names the file failure and the failed reset when a folder turns read-only mid-checkout",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, [
          "config",
          "filter.lock.smudge",
          "mkdir -p private-folder && chmod 555 private-folder; cat",
        ]);
        yield* git(cwd, ["config", "checkout.workers", "2"]);
        yield* git(cwd, ["config", "checkout.thresholdForParallelism", "1"]);
        yield* writeTextFile(cwd, ".gitattributes", "a/file-1 filter=lock\n");
        for (let index = 1; index <= 20; index += 1)
          yield* writeTextFile(cwd, `a/file-${index}`, `${index}\n`);
        yield* writeTextFile(cwd, "private-folder/private-name", "secret\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "a folder that turns read-only"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = NodePath.join(yield* makeTmpDir("git-worktrees-"), "private-checkout");

        const { logger, warnings } = collectWarnings();

        const error = yield* driver
          .createWorktree(
            { cwd, path: worktreePath, refName: initialBranch, newRefName: "private-branch" },
            // Progress is what ends Git's lines in a carriage return.
            { progress: { onCheckoutProgress: () => Effect.void } },
          )
          .pipe(Effect.flip, Effect.provide(Logger.layer([logger])));

        assert.include(
          error.message,
          "error: unable to create file …: Permission denied | fatal: Could not reset index file to revision '…'.",
        );
        assert.include(error.message, `Error output: ${error.stderrLength} characters.`);
        assert.notInclude(error.message, "private-");
        assert.notInclude(yield* encodeGitCommandError(error), "private-");
        // The first try, in Git's helper processes, words the same failure in its own way.
        const logged = JSON.stringify(warnings);
        assert.include(
          logged,
          "error: failed to open file '…': Permission denied | fatal: Could not reset index file to revision '…'.",
        );
        assert.notInclude(logged, "private-");
      }),
  );

  it.effect("names a failure of git worktree add that is in no listed shape", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const worktrees = yield* makeTmpDir("git-worktrees-");
      yield* writeTextFile(worktrees, "private-file", "in the way\n");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const error = yield* driver
        .createWorktree({
          cwd,
          path: NodePath.join(worktrees, "private-file", "checkout"),
          refName: initialBranch,
          newRefName: "private-branch",
        })
        .pipe(Effect.flip);

      assert.include(error.message, "fatal: could not create leading directories of '…': ");
      assert.notInclude(error.message, "private-");
    }),
  );

  it.effect.each(["repository", "worktree"] as const)(
    "refuses a low-space %s volume before git branch and worktree add",
    (volume) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const root = yield* makeTmpDir("git-worktrees-");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const writes: string[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const args = command.args.map(String);
            if (args[0] === "branch" || isWorktreeAdd(args)) writes.push(args.join(" "));
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(WorkspaceStatFs, async (target) => {
            if (target.startsWith(root) && target !== root) {
              throw Object.assign(new Error("missing"), { code: "ENOENT" });
            }
            const low = volume === "worktree" ? target === root : target.startsWith(cwd);
            return { blocks: 2 ** 22, bsize: 1024, bavail: low ? 3 : 2 ** 20 };
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const error = yield* driver
          .createWorktree({
            cwd,
            path: NodePath.join(root, "missing", "checkout"),
            refName: initialBranch,
            newRefName: "feature/blocked",
          })
          .pipe(Effect.flip);

        assert.deepEqual(writes, []);
        assert.deepInclude(error, { reason: "disk_full", freeBytes: 3072 });
        assert.include(error.message, "3072 bytes");
        assert.include(error.message, volume);
      }),
  );

  it.effect.each(["its own checkout", "the main checkout"])(
    "keeps the checkout on its branch when a rename run from %s stops after moving the ref",
    (from) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
        const checkout = (yield* Path.Path).join(yield* makeTmpDir("git-worktrees-"), "task");
        yield* git(cwd, ["worktree", "add", "-b", "t3/aaaa1111", checkout]);
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        // Git moves the ref, then points each checkout at the new name. A timeout can land between.
        const { driver } = yield* raceOnce(
          (args) => args.includes("branch") && args.includes("-m"),
          "",
          git(cwd, ["update-ref", "refs/heads/feat/search", commit]).pipe(
            Effect.andThen(git(cwd, ["update-ref", "-d", "refs/heads/t3/aaaa1111"])),
            Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
            Effect.orDie,
            Effect.asVoid,
          ),
        );

        const renamed = yield* driver.renameBranch({
          cwd: from === "its own checkout" ? checkout : cwd,
          oldBranch: "t3/aaaa1111",
          newBranch: "feat/search",
        });

        assert.equal(renamed.branch, "feat/search");
        assert.equal(yield* git(checkout, ["symbolic-ref", "HEAD"]), "refs/heads/feat/search");
        assert.equal(yield* git(checkout, ["status", "--porcelain"]), "");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
  );

  it.effect.each([
    ".git/worktrees/sibling/commondir",
    "/Users/alice/My Repo/.git/worktrees/sibling with space/commondir",
    String.raw`C:\Users\alice\repo\.git\worktrees\sibling\gitdir`,
  ])("repeats a worktree add that died on sibling %s Git was still registering", (commonDir) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "feature/racing"]);
      const path = yield* Path.Path;
      const { driver, spawned } = yield* raceOnce(
        isWorktreeAdd,
        siblingRegistrationFailure(commonDir),
      );
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "racing");

      yield* driver.createWorktree({ cwd, path: worktreePath, refName: "feature/racing" });

      assert.equal(yield* Ref.get(spawned), 2);
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/racing");
    }),
  );

  it.effect("keeps the failure of a worktree add whose checkout Git had already created", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "feature/racing"]);
      const path = yield* Path.Path;
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "racing");
      // A post-checkout hook that lists worktrees hits the race after the checkout exists.
      const { driver, spawned } = yield* raceOnce(
        isWorktreeAdd,
        siblingRegistrationFailure(".git/worktrees/sibling/commondir"),
        Effect.sync(() => NodeFS.mkdirSync(worktreePath, { recursive: true })),
      );

      const error = yield* driver
        .createWorktree({ cwd, path: worktreePath, refName: "feature/racing" })
        .pipe(Effect.flip);

      assert.equal(yield* Ref.get(spawned), 1);
      assert.equal(error.reason, "worktree_registration_incomplete");
    }),
  );

  it.effect("does not repeat another command that died on a sibling worktree", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const args = ["worktree", "add", "-b", "feature/racing", "../racing"];
      const { driver, spawned } = yield* raceOnce(
        (commandArgs) => commandArgs.join(" ") === args.join(" "),
        siblingRegistrationFailure(".git/worktrees/sibling/commondir"),
      );

      const error = yield* driver
        .execute({ operation: "test.addWorktree", cwd, args })
        .pipe(Effect.flip);

      assert.equal(yield* Ref.get(spawned), 1);
      assert.equal(error.reason, "worktree_registration_incomplete");
    }),
  );

  it.effect.each(["release/v2", "refs/heads/release/v2", "deadbeef"])(
    "records the branch name when creating a worktree from %s",
    (baseRef) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const baseBranch = baseRef.replace(/^refs\/heads\//, "");
        yield* git(cwd, ["branch", baseBranch]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: path.join(yield* makeTmpDir("git-worktrees-"), "branch"),
          refName: baseRef,
          newRefName: "feature/branch",
          baseRefName: baseRef,
        });

        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/branch.t3-merge-base"),
          baseBranch,
        );
      }),
  );

  it("parses checkout progress lines from git's stderr", () => {
    assert.deepStrictEqual(parseGitCheckoutProgressLine("Updating files:  78% (2104/2700)"), {
      percent: 78,
      completed: 2104,
      total: 2700,
    });
    assert.deepStrictEqual(
      parseGitCheckoutProgressLine("Updating files: 100% (2700/2700), done."),
      { percent: 100, completed: 2700, total: 2700 },
    );
    assert.strictEqual(parseGitCheckoutProgressLine("Preparing worktree (new branch 'x')"), null);
  });

  // NTFS rejects a newline in a file name, so there is nothing to preserve there.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "preserves newline characters in worktree paths when listing refs",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(worktreesRoot, "linked\nworktree");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, ["worktree", "add", "-b", "feature/newline-path", worktreePath]);

        const refs = yield* driver.listRefs({ cwd, refresh: true });
        const listedPath = refs.refs.find(
          (ref) => ref.name === "feature/newline-path",
        )?.worktreePath;

        if (typeof listedPath !== "string") {
          return assert.fail("expected the linked branch to include its worktree path");
        }
        assert.equal(
          NodeFS.realpathSync.native(listedPath),
          NodeFS.realpathSync.native(worktreePath),
        );
      }),
  );

  it.effect("keeps Git's exit code when the new branch already exists", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const error = yield* driver
        .createWorktree({
          cwd,
          path: path.join(yield* makeTmpDir("git-worktrees-"), "taken"),
          refName: initialBranch,
          newRefName: initialBranch,
        })
        .pipe(Effect.flip);

      assert.deepInclude(error, {
        operation: "GitVcsDriver.createWorktree.createBranch",
        reason: "branch_already_exists",
        exitCode: 128,
      });
      assert.include(error.message, "Exit code 128.");
      // A classified failure never quotes its stderr, which names refs and paths.
      assert.notInclude(error.message, "Git said");
    }),
  );

  it.effect("names Git's reason when the base commit is not in the repository", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const missingCommit = "0123456789abcdef0123456789abcdef01234567";
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "missing-base");

      const error = yield* driver
        .createWorktree({
          cwd,
          path: worktreePath,
          refName: missingCommit,
          newRefName: "t3/from-missing-commit",
        })
        .pipe(Effect.flip);

      // The failing step is `git branch`, not `git worktree add`, and the message must say so.
      assert.deepInclude(error, {
        operation: "GitVcsDriver.createWorktree.createBranch",
        detail: "git branch failed",
        exitCode: 128,
      });
      assert.notProperty(error, "reason");
      assert.include(error.message, "Exit code 128. Git said: fatal: Not a valid commit name …");
      assert.notInclude(error.message, missingCommit);
      assert.notProperty(error, "stderr");
    }),
  );

  it.effect("quotes the shape of the Git lines it knows, never a value in them", () =>
    Effect.gen(function* () {
      const email = "review-fixture@example.invalid";
      assert.equal(
        gitFailureFacts({
          exitCode: 1,
          stdout: "",
          stderr: "remote: error: No space left on device\nfatal: invalid reference: 'ENOSPC'",
        }).reason,
        "ref_not_found",
      );
      const stderr = [
        `fatal: empty ident name (for <${email}>) not allowed`,
        "fatal: unable to access 'https://user:token@example.com/repo.git?key=secret': Could not resolve host: example.com",
        `fatal: odd failure for ${email}`,
      ].join("\n");
      const facts = gitFailureFacts({ exitCode: 2, stdout: "", stderr }, { quoteGitLines: true });

      assert.equal(
        facts.diagnostics,
        "Exit code 2. Git said: fatal: empty ident name (for <…>) not allowed | fatal: unable to access '…': Could not resolve host: … | fatal: (message withheld)",
      );
      const error = new GitCommandError({
        operation: "GitVcsDriver.test",
        command: "git",
        cwd: "/repo",
        detail: "Git command exited with a non-zero status.",
        ...facts,
      });
      for (const text of [error.message, yield* encodeGitCommandError(error)]) {
        assert.include(text, "fatal: empty ident name (for <…>) not allowed");
        for (const value of [email, "token", "secret", "example.com"]) {
          assert.notInclude(text, value);
        }
      }
      assert.equal(facts.stderrLength, stderr.length);
      // Arguments can carry a secret that Git echoes, so the default keeps the exit code only.
      assert.equal(
        gitFailureFacts({ exitCode: 2, stdout: "", stderr }).diagnostics,
        "Exit code 2.",
      );
      assert.deepEqual(gitFailureFacts({ exitCode: null, stdout: "", stderr: "" }), {
        stdoutLength: 0,
        stderrLength: 0,
      });
    }),
  );

  it.effect.each([
    [
      "fatal: '/w/secret' contains modified or untracked files, use --force to delete it",
      "fatal: '…' contains modified or untracked files, use --force to delete it",
    ],
    [
      "fatal: cannot remove a locked working tree, lock reason: secret\nuse 'remove -f -f' to override or unlock first",
      "fatal: cannot remove a locked working tree, lock reason: …",
    ],
    [
      "fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first",
      "fatal: cannot remove a locked working tree;",
    ],
    [
      "fatal: working trees containing submodules cannot be moved or removed",
      "fatal: working trees containing submodules cannot be moved or removed",
    ],
    ["fatal: '/w/secret' is a main working tree", "fatal: '…' is a main working tree"],
    [
      "fatal: validation failed, cannot remove working tree: '/w/secret/.git' does not exist",
      "fatal: validation failed, cannot remove working tree: …",
    ],
    // die_errno appends `: <strerror>` to both.
    [
      "fatal: failed to run 'git status' on '/w/secret': No such file or directory",
      "fatal: failed to run 'git status' on '…': …",
    ],
    [
      "fatal: failed to run 'git status' on '/w/secret', code 128: No such file or directory",
      "fatal: failed to run 'git status' on '…', code …",
    ],
    ["error: failed to delete '/w/secret': Permission denied", "error: failed to delete '…': …"],
  ] as const)("keeps why Git refused to remove a worktree: %s", ([stderr, shape]) =>
    Effect.sync(() => {
      assert.equal(gitErrorLines(stderr), shape);
    }),
  );

  it("reads each line Git printed after a progress update", () => {
    const progress = "Updating files:  50% (1/2)\r";

    assert.equal(
      gitErrorLines(`${progress}error: failed to delete '/w/secret': Permission denied\n`),
      "error: failed to delete '…': …",
    );
    assert.equal(
      gitFailureFacts({
        exitCode: 128,
        stdout: "",
        stderr: `${progress}error: unable to write file secret: No space left on device\n${failedReset}\n`,
      }).reason,
      "disk_full",
    );
  });

  it("shows an unlisted message in Git's own words, never in another program's", () => {
    const facts = (trace: string) =>
      gitFailureFacts(
        {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: the gremlins ate secret-name (100% of it)\n",
          errorShapes: gitErrorShapes(trace),
        },
        { quoteGitLines: true },
      ).diagnostics;
    const message = "the gremlins ate secret-name (100% of it)";

    assert.equal(
      facts(traceErrorEvent(message, "the gremlins ate %s (%d%% of it)")),
      "Exit code 128. Git said: fatal: the gremlins ate … (…% of it)",
    );
    // Git Credential Manager writes to the same trace, and its `fmt` can hold the message itself.
    assert.equal(
      facts(traceErrorEvent(message, message, "C:\\src\\Trace2.cs")),
      "Exit code 128. Git said: fatal: (message withheld)",
    );
    assert.equal(
      facts(traceErrorEvent(message, "%s: %s")),
      "Exit code 128. Git said: fatal: (message withheld)",
    );
    // Longer than any format of Git's, so not one of them.
    assert.equal(
      facts(traceErrorEvent(message, `the gremlins ate %s ${"and more ".repeat(40)}`)),
      "Exit code 128. Git said: fatal: (message withheld)",
    );
  });

  it("names every failure Git can print while it adds and checks out a worktree", () => {
    const placeholder = /%(?:\.4)?[ds]/g;
    const diagnosed = (message: string, format: string) =>
      gitErrorLines(
        `Updating files:  50% (1/2)\rerror: ${message}\n`,
        gitErrorShapes(traceErrorEvent(message, format)),
      );

    assert.deepEqual(
      GIT_CHECKOUT_FORMATS.map((format) =>
        diagnosed(
          format.replace(placeholder, (value) => (value === "%d" ? "128" : "/w/secret")),
          format,
        ),
      ),
      GIT_CHECKOUT_FORMATS.map(
        (format) => `error: ${format.split("\n")[0]?.replace(placeholder, "…")}`,
      ),
    );
    assert.deepEqual(
      GIT_CHECKOUT_MESSAGES_WITHOUT_FORMAT.map((message) => diagnosed(message, "%s")).filter(
        (line) => /withheld|secret/.test(line),
      ),
      [],
    );
  });

  it.effect("creates worktrees under the configured worktrees directory", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const created = yield* driver.createWorktree(
        { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
        { worktreesDirectory },
      );
      assert.equal(
        pathService.dirname(created.worktree.path),
        pathService.join(worktreesDirectory, pathService.basename(cwd)),
      );
      assert.match(
        pathService.basename(created.worktree.path),
        /^feature-custom-dir-[0-9a-f]{16}$/,
      );
      assert.equal(yield* fileSystem.exists(created.worktree.path), true);

      yield* git(cwd, ["worktree", "remove", "--force", created.worktree.path]);
      yield* git(cwd, ["branch", "-D", "feature/custom-dir"]);
      yield* fileSystem.makeDirectory(created.worktree.path);
      const leftover = pathService.join(created.worktree.path, "notes.txt");
      yield* fileSystem.writeFileString(leftover, "my notes");
      const recreated = yield* driver.createWorktree(
        { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
        { worktreesDirectory },
      );
      assert.notEqual(recreated.worktree.path, created.worktree.path);
      assert.equal(
        yield* git(recreated.worktree.path, ["branch", "--show-current"]),
        "feature/custom-dir",
      );
      assert.deepEqual(yield* fileSystem.readDirectory(created.worktree.path), ["notes.txt"]);

      const error = yield* driver
        .createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
          { worktreesDirectory: "relative/worktrees" },
        )
        .pipe(Effect.flip);
      assert.match(error.detail, /must be an absolute folder on this machine/);

      const rootError = yield* driver
        .createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/root-dir" },
          { worktreesDirectory: "/" },
        )
        .pipe(Effect.flip);
      assert.match(rootError.detail, /not a drive root/);
    }),
  );

  it.effect(
    "keeps generated paths distinct across branch spellings and equal repository basenames",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeTmpDir();
        const worktreesDirectory = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const paths = new Set<string>();
        for (const owner of ["one", "two"]) {
          const cwd = path.join(root, owner, "repository");
          yield* fs.makeDirectory(cwd, { recursive: true });
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          for (const branch of ["feat/a", "feat-a"]) {
            const created = yield* driver.createWorktree(
              { cwd, path: null, refName: initialBranch, newRefName: branch },
              { worktreesDirectory },
            );
            paths.add(created.worktree.path);
            assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
          }
        }
        assert.equal(paths.size, 4);
      }),
  );

  it.effect(
    "allocates a separate managed directory when a family release reserves the default path",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
          (db) =>
            Effect.sync(() => {
              for (const stmt of WORKTREE_OWNERSHIP_SCHEMA_SQL) db.exec(stmt);
            }),
          (db) => Effect.sync(() => db.close()),
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* existingWorkspacePath(yield* makeTmpDir());
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const base = yield* existingWorkspacePath(yield* makeTmpDir("managed-family-"));
        const directory = path.join(base, "managed");
        const alias = path.join(base, "alias");
        yield* fs.makeDirectory(directory);
        yield* linkDirectory(directory, alias);
        const branch = "feature/" + "a".repeat(45);
        const input = { cwd, refName: initialBranch, newRefName: branch, path: null };
        const original = (yield* driver.createWorktree(input, { worktreesDirectory: directory }))
          .worktree.path;
        const { file } = yield* queueWorktreeRelease({
          stateDir,
          threadId: "original-owner",
          runId: "finished",
          worktreePath: original,
          durableRef: "refs/heads/" + initialBranch,
        });
        const initialRow = yield* getWorkspaceInDatabase(dbPath, original);
        const request = yield* decodeReleaseRequest(initialRow!.requestJson!);
        const family = ({ threadId: owner, runId }: typeof request) =>
          [owner, owner + "-child"].map((threadId) => ({
            threadId,
            runId,
            projectId: "project",
            lineage: {
              parentThreadId: threadId === owner ? null : owner,
              relationshipToParent: threadId === owner ? null : "subagent",
              rootThreadId: owner,
            },
          }));
        const contents = JSON.stringify({ ...request, family: family(request) });
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: original,
          state: "released",
          releaseStage: "released",
          requestJson: contents,
        });
        yield* git(cwd, ["worktree", "remove", original]);
        yield* git(cwd, ["branch", "-d", branch]);
        yield* fs.remove(path.dirname(original), { recursive: true });

        const replacement = (yield* driver.createWorktree(input, { worktreesDirectory: alias }))
          .worktree.path;
        assert.notEqual(yield* existingWorkspacePath(replacement), original);
        assert.isFalse(yield* fs.exists(original));
        assert.equal(yield* git(replacement, ["symbolic-ref", "--short", "HEAD"]), branch);
        assert.equal((yield* getWorkspaceInDatabase(dbPath, original))?.requestJson, contents);
        assert.isAtMost(path.basename(replacement).length, 40);
        const next = yield* queueWorktreeRelease({
          stateDir,
          threadId: "new-owner",
          runId: "next",
          worktreePath: replacement,
          durableRef: "refs/heads/" + initialBranch,
        });
        assert.notEqual(next.file, file);
        yield* git(cwd, ["worktree", "remove", replacement]);
        const nextRow = yield* getWorkspaceInDatabase(dbPath, replacement);
        const queued = yield* decodeReleaseRequest(nextRow!.requestJson!);
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: replacement,
          state: "active",
          releaseStage: "setup",
          requestJson: JSON.stringify({ ...queued, family: family(queued) }),
        });
        const subsequent = (yield* driver.createWorktree(
          { cwd, refName: branch, path: null },
          { worktreesDirectory: alias },
        )).worktree.path;
        assert.notEqual(subsequent, replacement);
        yield* git(cwd, ["worktree", "remove", subsequent]);
        yield* fs.writeFileString(subsequent, "local data");
        const fresh = (yield* driver.createWorktree(
          { cwd, refName: branch, path: null },
          { worktreesDirectory: alias },
        )).worktree.path;
        assert.notEqual(fresh, subsequent);
        assert.equal(yield* fs.readFileString(subsequent), "local data");
        yield* git(cwd, ["worktree", "remove", fresh]);
        const restored = yield* driver.createWorktree({ cwd, refName: branch, path: original });
        assert.equal(restored.worktree.path, original);
        assert.equal(yield* git(original, ["symbolic-ref", "--short", "HEAD"]), branch);
      }),
  );

  it.effect(
    "allocates a separate managed directory when a singleton release reserves the default path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
          (db) =>
            Effect.sync(() => {
              for (const stmt of WORKTREE_OWNERSHIP_SCHEMA_SQL) db.exec(stmt);
            }),
          (db) => Effect.sync(() => db.close()),
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* existingWorkspacePath(yield* makeTmpDir());
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* existingWorkspacePath(
          yield* makeTmpDir("managed-singleton-"),
        );
        const create = (newRefName: string) =>
          driver.createWorktree(
            { cwd, refName: initialBranch, newRefName, path: null },
            { worktreesDirectory },
          );
        const original = (yield* create("feature/restore")).worktree.path;
        yield* queueWorktreeRelease({
          stateDir,
          threadId: "original-owner",
          runId: "finished",
          worktreePath: original,
          durableRef: "refs/heads/" + initialBranch,
        });
        const contents = (yield* getWorkspaceInDatabase(dbPath, original))!.requestJson!;
        yield* git(cwd, ["worktree", "remove", original]);
        yield* setReleaseStageInDatabase(dbPath, {
          worktreePath: original,
          state: "released",
          releaseStage: "released",
        });

        const replacement = (yield* create("feature-restore")).worktree.path;

        assert.notEqual(replacement, original);
        assert.isFalse(yield* fs.exists(original));
        assert.equal((yield* getWorkspaceInDatabase(dbPath, original))?.requestJson, contents);
      }),
  );

  it.effect("keeps generated worktree folders short without changing long branch names", () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      // git lists real paths; macOS tmpdir sits behind /var -> /private/var.
      const worktreesDirectory = NodeFS.realpathSync.native(yield* makeTmpDir("custom-worktrees-"));
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const folders = new Set<string>();
      const branches = [
        `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"c".repeat(90)}`,
        `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"d".repeat(90)}`,
        `feature/${"a".repeat(40)}/5fac`,
        `feature/${"a".repeat(40)}/18828`,
        `${"a".repeat(22)}😀/${"b".repeat(30)}`,
        "😀".repeat(60),
        "界".repeat(80),
        "z".repeat(40),
        "z".repeat(41),
      ];
      for (const branch of branches) {
        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: branch },
          { worktreesDirectory },
        );
        const folder = pathService.basename(created.worktree.path);
        assert.isAtMost(Buffer.byteLength(folder), 40);
        assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
        assert.include(
          (yield* git(cwd, ["worktree", "list", "--porcelain", "-z"])).split("\0"),
          `worktree ${created.worktree.path.split(pathService.sep).join("/")}`,
        );
        folders.add(folder);
      }
      assert.equal(folders.size, branches.length);
    }),
  );
});

const stageLocalSubmodule = (cwd: string, name: string, source: string) =>
  Effect.gen(function* () {
    const head = yield* git(source, ["rev-parse", "HEAD"]);
    yield* writeTextFile(
      cwd,
      ".gitmodules",
      `[submodule "${name}"]\n\tpath = ${name}\n\turl = ${NodeURL.pathToFileURL(source).href}\n`,
    );
    yield* git(cwd, ["add", ".gitmodules"]);
    yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${head},${name}`]);
    return head;
  });

it.layer(layerTest)("Git worktree submodules", (it) => {
  it.effect.each([
    ["recursive", false],
    ["recursive", true],
    ["top-level", false],
    ["top-level", true],
  ] as const)("finishes a slow submodule checkout (%s, progress: %s)", ([submodules, progress]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;

      const submoduleRepo = yield* makeTmpDir("git-submodule-");
      yield* initRepoWithCommit(submoduleRepo);
      yield* writeTextFile(submoduleRepo, ".gitattributes", "* text eol=lf\n");
      yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
      yield* git(submoduleRepo, ["add", "."]);
      yield* git(submoduleRepo, ["commit", "-m", "shared"]);

      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      // A file URL transfers a pack like a network remote; a plain path hardlinks silently.
      yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
      const recordedHead = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);
      yield* git(cwd, ["commit", "-m", "add submodule"]);
      yield* writeTextFile(submoduleRepo, "SHARED.md", "# newer remote default\n");
      yield* git(submoduleRepo, ["commit", "-am", "advance remote default"]);

      const updateStarted = yield* Deferred.make<void>();
      const releaseUpdate = yield* Deferred.make<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "submodule" &&
            command.args[1] === "update"
          ) {
            yield* Deferred.succeed(updateStarted, undefined);
            yield* Deferred.await(releaseUpdate);
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
      const lines = yield* Ref.make<ReadonlyArray<string>>([]);

      const worktreePath = pathService.join(
        yield* makeTmpDir("git-worktrees-"),
        "submodule-worktree",
      );
      const creation = yield* driver
        .createWorktree(
          {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/submodules",
          },
          {
            submodules,
            progress: {
              onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
              ...(progress
                ? {
                    onSubmoduleLine: (line: string) =>
                      Ref.update(lines, (items) => [...items, line]),
                  }
                : {}),
            },
          },
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(updateStarted);
      yield* TestClock.adjust("6 minutes");
      yield* Deferred.succeed(releaseUpdate, undefined);
      yield* Fiber.join(creation);

      assert.deepEqual(yield* Ref.get(finished), [{ ok: true, detail: null }]);
      assert.equal(
        yield* fileSystem.exists(pathService.join(worktreePath, "shared", "SHARED.md")),
        true,
      );
      assert.equal(
        yield* git(pathService.join(worktreePath, "shared"), ["rev-parse", "HEAD"]),
        recordedHead,
      );
      assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
      assert.equal(
        yield* git(pathService.join(worktreePath, "shared"), ["status", "--porcelain"]),
        "",
      );
      if (progress) {
        assert.isTrue((yield* Ref.get(lines)).some((line) => line.startsWith("Receiving objects")));
      }
    }).pipe(withGitFileProtocol),
  );

  it.effect("still creates the worktree when submodule checkout fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;

      const submoduleRepo = yield* makeTmpDir("git-submodule-");
      yield* initRepoWithCommit(submoduleRepo);

      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
      yield* fileSystem.writeFileString(
        pathService.join(cwd, ".gitmodules"),
        (yield* fileSystem.readFileString(pathService.join(cwd, ".gitmodules"))) +
          '[submodule "missing"]\n\tpath = missing\n\turl = /nonexistent/repo.git\n',
      );
      yield* git(cwd, ["add", "."]);
      const gitlink = yield* git(cwd, ["rev-parse", "HEAD"]);
      yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},missing`]);
      yield* git(cwd, ["commit", "-m", "add unreachable submodule"]);

      const worktreePath = pathService.join(
        yield* makeTmpDir("git-worktrees-"),
        "broken-submodule-worktree",
      );
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
      const created = yield* driver.createWorktree(
        {
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/broken-submodules",
        },
        {
          progress: {
            onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
          },
        },
      );

      assert.equal(created.worktree.path, worktreePath);
      assert.equal(yield* fileSystem.exists(worktreePath), true);
      const results = yield* Ref.get(finished);
      assert.lengthOf(results, 1);
      assert.isFalse(results[0]!.ok);
      assert.include(results[0]!.detail, "GitVcsDriver.createWorktree.updateSubmodules");
      // A submodule that did clone must not be left as a bare gitdir that reads as modified.
      assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
    }).pipe(withGitFileProtocol),
  );

  it.effect("resolves the submodule mode from the option, then t3.json", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;

      const nestedRepo = yield* makeTmpDir("git-nested-");
      yield* initRepoWithCommit(nestedRepo);
      yield* writeTextFile(nestedRepo, "NESTED.md", "# nested\n");
      yield* git(nestedRepo, ["add", "."]);
      yield* git(nestedRepo, ["commit", "-m", "nested"]);
      const innerRepo = yield* makeTmpDir("git-inner-");
      yield* initRepoWithCommit(innerRepo);
      yield* writeTextFile(innerRepo, "INNER.md", "# inner\n");
      yield* git(innerRepo, ["add", "INNER.md"]);
      yield* stageLocalSubmodule(innerRepo, "nested", nestedRepo);
      yield* git(innerRepo, ["commit", "-m", "inner"]);

      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* stageLocalSubmodule(cwd, "inner", innerRepo);
      yield* git(cwd, ["commit", "-m", "add submodule"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreesDir = yield* makeTmpDir("git-worktrees-");

      const createWithMode = Effect.fn(function* (
        fileMode: WorktreeSubmodules,
        branch: string,
        submodules: WorktreeSubmodules | null = null,
      ) {
        yield* writeTextFile(cwd, "t3.json", `{ "worktreeSubmodules": "${fileMode}" }`);
        yield* git(cwd, ["add", "t3.json"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", `submodules: ${fileMode}`]);
        const worktreePath = pathService.join(worktreesDir, branch);
        const disabled = yield* Ref.make<"settings" | "t3.json" | false>(false);
        yield* driver.createWorktree(
          { cwd, path: worktreePath, refName: initialBranch, newRefName: branch },
          {
            submodules,
            progress: { onSubmodulesDisabled: ({ source }) => Ref.set(disabled, source) },
          },
        );
        return {
          disabled: yield* Ref.get(disabled),
          inner: yield* fileSystem.exists(pathService.join(worktreePath, "inner", "INNER.md")),
          nested: yield* fileSystem.exists(
            pathService.join(worktreePath, "inner", "nested", "NESTED.md"),
          ),
        };
      });

      assert.deepEqual(yield* createWithMode("recursive", "recursive"), {
        disabled: false,
        inner: true,
        nested: true,
      });
      assert.deepEqual(yield* createWithMode("top-level", "top-level"), {
        disabled: false,
        inner: true,
        nested: false,
      });
      assert.deepEqual(yield* createWithMode("recursive", "setting-none", "none"), {
        disabled: "settings",
        inner: false,
        nested: false,
      });
      assert.deepEqual(yield* createWithMode("none", "setting-wins", "top-level"), {
        disabled: false,
        inner: true,
        nested: false,
      });
      assert.deepEqual(yield* createWithMode("none", "none"), {
        disabled: "t3.json",
        inner: false,
        nested: false,
      });
    }).pipe(withGitFileProtocol),
  );
});

it.layer(layerTest)("Git worktree locks and removal", (it) => {
  it.effect("waits on the admin folder of a checkout whose folder is gone before removing it", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "gone");
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/gone",
      });
      const admin = yield* existingWorkspacePath(
        (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim(),
      );
      yield* fileSystem.remove(worktreePath, { recursive: true });
      const awaited: Array<string> = [];
      const operation = "test.removeGoneCheckout";
      const remove = yield* prepareLinkedWorktreeRemoval({
        operation,
        cwd,
        worktreePath,
        force: false,
        execute: driver.execute,
        awaitIndexRefresh: (gitDir) =>
          Effect.sync(() => awaited.push(gitDir)).pipe(
            Effect.andThen(driver.awaitWorktreeIndexRefresh(gitDir)),
          ),
        run: (args) => driver.execute({ operation, cwd, args }),
      });

      assert.equal(awaited.length, 1);
      const covered = pathService.relative(yield* existingWorkspacePath(awaited[0]!), admin);
      assert.isFalse(covered.startsWith("..") || pathService.isAbsolute(covered));
      yield* remove;
      assert.equal(yield* fileSystem.exists(admin), false);
    }),
  );

  it.effect("still creates the worktree when the base-ref config stays locked", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "locked-config");
      yield* writeTextFile(cwd, ".git/config.lock", "");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const created = yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/locked-config",
        baseRefName: initialBranch,
      });

      assert.deepEqual(created.worktree, {
        path: worktreePath,
        refName: "feature/locked-config",
      });
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/locked-config");
      assert.equal(
        yield* fileSystem.readFileString(pathService.join(worktreePath, "README.md")),
        "# test\n",
      );
      assert.equal(
        yield* driver.readConfigValue(worktreePath, "branch.feature/locked-config.t3-merge-base"),
        null,
      );
      assert.equal(yield* fileSystem.exists(pathService.join(cwd, ".git/config.lock")), true);
    }),
  );

  it.effect.each([false, true])(
    "cleans up links left by successful worktree removal, preserving ordinary files: %s",
    (keepFile) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        yield* writeTextFile(outside, "keep.txt", "external target\n");
        const worktreePath = pathService.join(cwd, "leftover");
        const nested = pathService.join(worktreePath, "node_modules");
        yield* fileSystem.makeDirectory(nested, { recursive: true });
        yield* fileSystem.makeDirectory(pathService.join(worktreePath, "empty"));
        NodeFS.symlinkSync(outside, pathService.join(worktreePath, "linked"), "junction");
        NodeFS.symlinkSync(outside, pathService.join(nested, "pkg"), "junction");
        if (keepFile) {
          yield* writeTextFile(worktreePath, "notes/draft.txt", "new work\n");
        }

        // Git removes symlinks on Unix; simulate its successful Windows removal
        // leaving junctions behind so the cleanup is exercised on every platform.
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          command.args.join(" ").includes("worktree remove")
            ? Effect.succeed(makeSuccessfulHandle(""))
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        yield* driver.removeWorktree({ cwd, path: worktreePath });

        assert.equal(
          yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
          "external target\n",
        );
        if (keepFile) {
          assert.deepEqual(yield* fileSystem.readDirectory(worktreePath), ["notes"]);
          assert.equal(
            yield* fileSystem.readFileString(pathService.join(worktreePath, "notes/draft.txt")),
            "new work\n",
          );
        } else {
          assert.equal(yield* fileSystem.exists(worktreePath), false);
        }
      }),
  );

  it.effect("keeps a worktree whose untracked files status is configured to hide", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "hidden");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/hidden",
      });
      yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
      yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
      assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

      const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

      assert.isTrue(Result.isFailure(result));
      const fileSystem = yield* FileSystem.FileSystem;
      assert.equal(
        yield* fileSystem.readFileString(pathService.join(worktreePath, "notes.txt")),
        "draft\n",
      );
    }),
  );

  it.effect(
    "says why a worktree could not be removed when Git's words are in no listed shape",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        // On Windows the driver removes a linked worktree itself, so Git is asked about this one.
        const checkout = NodePath.join(yield* makeTmpDir("git-worktrees-"), "private-checkout");
        yield* git(cwd, ["init", checkout]);
        yield* git(cwd, ["config", "core.bare", "private-value"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver.removeWorktree({ cwd, path: checkout }).pipe(Effect.flip);

        assert.include(error.message, "fatal: bad boolean config value '…' for '…'");
        assert.notInclude(error.message, "private-");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "removes a worktree whose .git file git-annex replaced with a symlink, keeping the symlink when refused",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "annexed");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/annexed",
        });
        const gitFile = pathService.join(worktreePath, ".git");
        const adminDir = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
        NodeFS.rmSync(gitFile);
        NodeFS.symlinkSync(adminDir, gitFile);
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

        const refused = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(refused));
        assert.isTrue(NodeFS.lstatSync(gitFile).isSymbolicLink());
        assert.equal(NodeFS.realpathSync(gitFile), NodeFS.realpathSync(adminDir));
        NodeFS.rmSync(pathService.join(worktreePath, "notes.txt"));

        yield* driver.removeWorktree({ cwd, path: worktreePath });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.isFalse(NodeFS.existsSync(adminDir));
      }),
  );

  it.effect("leaves a folder alone that only shares the worktree's short name", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "short");
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/short",
      });
      // Unrelated to the worktree, but resolving "short" against cwd lands here.
      const outside = yield* makeTmpDir("git-worktree-link-target-");
      const unrelated = pathService.join(cwd, "short");
      NodeFS.mkdirSync(unrelated);
      NodeFS.symlinkSync(outside, pathService.join(unrelated, "linked"), "junction");

      yield* Effect.result(driver.removeWorktree({ cwd, path: "short" }));

      assert.isTrue(NodeFS.lstatSync(pathService.join(unrelated, "linked")).isSymbolicLink());
      assert.equal(yield* fileSystem.exists(worktreePath), true);
    }),
  );

  it.effect("force-removes a worktree without deleting what its junctions point to", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
      yield* git(cwd, ["add", ".gitignore"]);
      yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const outside = yield* makeTmpDir("git-worktree-link-target-");
      yield* writeTextFile(outside, "keep.txt", "keep\n");
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "linked");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/linked",
      });
      // Junctions on Windows, the way pnpm links packages; symlinks elsewhere.
      NodeFS.mkdirSync(pathService.join(worktreePath, "node_modules"));
      NodeFS.symlinkSync(
        outside,
        pathService.join(worktreePath, "node_modules", "dep"),
        "junction",
      );
      NodeFS.symlinkSync(outside, pathService.join(worktreePath, "shared"), "junction");

      yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });

      assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), []);
      assert.equal(
        yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
        "keep\n",
      );
    }),
  );

  it.effect("keeps the junctions of a worktree that git refuses to remove", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
      yield* git(cwd, ["add", ".gitignore"]);
      yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
      const pathService = yield* Path.Path;
      const outside = yield* makeTmpDir("git-worktree-link-target-");
      const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "linked");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/linked",
      });
      const link = pathService.join(worktreePath, "node_modules");
      NodeFS.symlinkSync(outside, link, "junction");
      yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

      const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

      assert.isTrue(Result.isFailure(result));
      assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
      assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), ["linked"]);
    }),
  );

  it.effect("refuses to prune a missing Windows checkout with a pending removal stage", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const checkout = path.join(yield* makeTmpDir("git-worktrees-"), "staged");
      yield* driver.createWorktree({
        cwd,
        path: checkout,
        refName: initialBranch,
        newRefName: "recover-me",
      });
      const admin = yield* git(checkout, ["rev-parse", "--absolute-git-dir"]);
      yield* fs.rename(checkout, windowsRemovalStage(checkout));
      const result = yield* Effect.result(driver.pruneWorktrees({ cwd, path: checkout }));
      assert.isTrue(Result.isFailure(result));
      assert.isTrue(yield* fs.exists(path.join(admin.trim(), "HEAD")));
      assert.include(
        yield* git(cwd, ["worktree", "list", "--porcelain"]),
        "branch refs/heads/recover-me",
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "leaves unrelated missing checkouts intact when removing an already-gone worktree",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreesRoot = yield* makeTmpDir("git-worktrees-");
        const stalePath = pathService.join(worktreesRoot, "stale");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: stalePath,
          refName: initialBranch,
          newRefName: "feature/stale",
        });
        yield* fileSystem.remove(stalePath, { recursive: true });

        yield* driver.removeWorktree({
          cwd,
          path: pathService.join(worktreesRoot, "never-registered"),
        });

        const registered = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.include(registered, "branch refs/heads/feature/stale");
      }),
  );

  it.effect("prunes a missing checkout from legacy Git's CRLF worktree list", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const checkout = NodePath.join(yield* makeTmpDir("git-worktrees-"), "missing");
      yield* git(cwd, ["worktree", "add", "-b", "legacy", checkout]);
      yield* (yield* FileSystem.FileSystem).remove(checkout, { recursive: true });
      const listed = yield* git(cwd, ["worktree", "list", "--porcelain"]);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("worktree") &&
          command.args.includes("list")
        ) {
          return Effect.succeed(
            command.args.includes("-z")
              ? ChildProcessSpawner.makeHandle({
                  ...makeFailedHandle("usage: git worktree list [--porcelain]"),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(129)),
                })
              : makeSuccessfulHandle(listed.replace(/\r?\n/g, "\r\n") + "\r\n\r\n"),
          );
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      yield* driver.pruneWorktrees({ cwd, path: checkout });
      assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "refs/heads/legacy");
    }),
  );

  it.effect(
    "removes only the requested missing registration and leaves a staged Windows sibling alone",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreesRoot = yield* makeTmpDir("git-worktrees-");
        const missingCheckout = pathService.join(worktreesRoot, "missing-a");
        const stagedCheckout = pathService.join(worktreesRoot, "staged-b");

        yield* driver.createWorktree({
          cwd,
          path: missingCheckout,
          refName: initialBranch,
          newRefName: "recover-a",
        });
        yield* driver.createWorktree({
          cwd,
          path: stagedCheckout,
          refName: initialBranch,
          newRefName: "staged-b",
        });
        const stagedAdmin = (yield* git(stagedCheckout, [
          "rev-parse",
          "--absolute-git-dir",
        ])).trim();
        yield* fileSystem.remove(missingCheckout, { recursive: true });
        yield* fileSystem.rename(stagedCheckout, windowsRemovalStage(stagedCheckout));

        yield* driver.pruneWorktrees({ cwd, path: missingCheckout });

        const registered = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.notInclude(registered, "branch refs/heads/recover-a");
        assert.include(registered, "branch refs/heads/staged-b");
        assert.isTrue(yield* fileSystem.exists(pathService.join(stagedAdmin, "HEAD")));
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "keeps a damaged sibling's staged data and history when clearing a missing checkout",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const root = yield* makeTmpDir("git-worktrees-");
        const missing = NodePath.join(root, "missing");
        const damaged = NodePath.join(root, "damaged");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["worktree", "add", "-b", "missing", missing]);
        yield* git(missing, ["commit", "--allow-empty", "-m", "keep this commit"]);
        const tip = yield* git(missing, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["worktree", "add", "-b", "damaged", damaged]);
        yield* writeTextFile(damaged, "draft", "staged data");
        yield* git(damaged, ["add", "draft"]);
        const admin = (yield* git(damaged, ["rev-parse", "--absolute-git-dir"])).trim();
        const snapshot = () =>
          ["HEAD", "index", "logs/HEAD", "gitdir"].map((name) =>
            NodeFS.readFileSync(NodePath.join(admin, name)),
          );
        const before = snapshot();
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(missing, { recursive: true });
        yield* fs.remove(NodePath.join(damaged, ".git"));

        yield* driver.pruneWorktrees({ cwd, path: missing });

        assert.deepEqual(snapshot(), before);
        assert.strictEqual(
          yield* fs.readFileString(NodePath.join(damaged, "draft")),
          "staged data",
        );
        const listing = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.notInclude(listing, "branch refs/heads/missing");
        assert.include(listing, "branch refs/heads/damaged");
        assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/missing"]), tip);
      }),
  );

  it.effect.each(["amend", "rebase", "reset"] as const)(
    "recreates a missing checkout after %s and preserves its previous commit locally",
    (rewrite) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const checkout = NodePath.join(yield* makeTmpDir("git-worktrees-"), "rewritten");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["worktree", "add", "-b", "topic", checkout]);
        if (rewrite === "reset") {
          yield* git(checkout, ["commit", "--allow-empty", "-m", "before reset"]);
        }
        yield* writeTextFile(checkout, "feature.txt", "local work");
        yield* git(checkout, ["add", "feature.txt"]);
        yield* git(checkout, ["commit", "-m", "original"]);
        const original = (yield* git(checkout, ["rev-parse", "HEAD"])).trim();
        if (rewrite === "amend") {
          yield* git(checkout, ["commit", "--amend", "-m", "revised"]);
        } else if (rewrite === "reset") {
          yield* git(checkout, ["reset", "--hard", "HEAD~"]);
        } else {
          yield* git(cwd, ["commit", "--allow-empty", "-m", "new base"]);
          yield* git(checkout, ["rebase", (yield* git(cwd, ["rev-parse", "HEAD"])).trim()]);
        }
        const revised = yield* git(checkout, ["rev-parse", "HEAD"]);
        assert.notEqual(original, revised.trim());
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(checkout, { recursive: true });
        yield* driver.pruneWorktrees({ cwd, path: checkout });
        yield* git(cwd, ["worktree", "add", checkout, "topic"]);
        assert.equal(yield* git(checkout, ["rev-parse", "HEAD"]), revised);
        if (rewrite === "reset") {
          assert.isFalse(yield* fs.exists(NodePath.join(checkout, "feature.txt")));
        } else {
          assert.equal(
            yield* fs.readFileString(NodePath.join(checkout, "feature.txt")),
            "local work",
          );
        }
        const pinned = yield* git(cwd, [
          "for-each-ref",
          "--format=%(objectname)",
          "refs/archive/t3-orphaned/",
        ]);
        assert.deepEqual(pinned.trim().split("\n"), [original]);
      }),
  );

  it.effect.each([
    "draft",
    "auto-merge",
    "invalid rebase tip",
    "merge conflict",
    "pin collision",
  ] as const)("keeps the missing registration when recovery would lose data (%s)", (risk) =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const checkout = NodePath.join(yield* makeTmpDir("git-worktrees-"), "missing");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["worktree", "add", "-b", "topic", checkout]);
      yield* git(checkout, ["commit", "--allow-empty", "-m", "original"]);
      const original = (yield* git(checkout, ["rev-parse", "HEAD"])).trim();
      yield* git(checkout, ["commit", "--allow-empty", "--amend", "-m", "revised"]);
      const admin = (yield* git(checkout, ["rev-parse", "--absolute-git-dir"])).trim();
      const ref = "refs/archive/t3-orphaned/" + original;
      if (risk === "draft") yield* writeTextFile(admin, "COMMIT_EDITMSG", "private notes\n");
      if (risk === "auto-merge") yield* writeTextFile(admin, "AUTO_MERGE", original + "\n");
      if (risk === "invalid rebase tip") {
        const tree = (yield* git(checkout, ["rev-parse", "HEAD^{tree}"])).trim();
        yield* writeTextFile(admin, "REBASE_HEAD", tree + "\n");
      }
      if (risk === "merge conflict") yield* writeTextFile(admin, "MERGE_RR", "unresolved");
      if (risk === "pin collision") yield* git(cwd, ["update-ref", ref, "HEAD"]);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(checkout, { recursive: true });
      assert.isTrue(
        Result.isFailure(yield* Effect.result(driver.pruneWorktrees({ cwd, path: checkout }))),
      );
      assert.isTrue(yield* fs.exists(NodePath.join(admin, "index")));
      if (risk === "pin collision") {
        assert.equal(yield* git(cwd, ["rev-parse", ref]), yield* git(cwd, ["rev-parse", "HEAD"]));
      }
    }),
  );

  it.effect("keeps the requested missing checkout's only copy of staged work", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const checkout = NodePath.join(yield* makeTmpDir("git-worktrees-"), "missing");
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["worktree", "add", "-b", "draft", checkout]);
      yield* writeTextFile(checkout, "draft", "staged work");
      yield* git(checkout, ["add", "draft"]);
      const admin = (yield* git(checkout, ["rev-parse", "--absolute-git-dir"])).trim();
      const fs = yield* FileSystem.FileSystem;
      const index = yield* fs.readFile(NodePath.join(admin, "index"));
      yield* fs.remove(checkout, { recursive: true });

      for (const action of [
        driver.pruneWorktrees({ cwd, path: checkout }),
        driver.removeWorktree({ cwd, path: checkout, force: true }),
      ]) {
        assert.isTrue(Result.isFailure(yield* Effect.result(action)));
        assert.deepEqual(yield* fs.readFile(NodePath.join(admin, "index")), index);
      }
    }),
  );

  it.effect("reads localStatus branch names starting with '(' accurately", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      for (const branchName of ["(release)", "(detached)", "(initial)"]) {
        yield* git(cwd, ["checkout", "-b", branchName]);
        const status = yield* driver.statusDetailsLocal(cwd);
        assert.equal(status.branch, branchName);
      }

      yield* git(cwd, ["checkout", "--detach", "HEAD"]);
      const detached = yield* driver.statusDetailsLocal(cwd);
      assert.isNull(detached.branch);
    }),
  );
});
