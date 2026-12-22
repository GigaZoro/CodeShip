import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as GitVcsDriver from "./GitVcsDriver.ts";
import { git, initRepoWithCommit, layerTest, makeTmpDir } from "./GitVcsDriverCore.testkit.ts";
import {
  ensureManagedWorktreeLock,
  MANAGED_WORKTREE_LOCK_REASON,
  releaseManagedWorktreeLock,
} from "./managedWorktreeLock.ts";
import { prepareLinkedWorktreeRemoval } from "./worktreeRemoval.ts";

const operation = "test.managedWorktreeLock";

const makeCheckout = (name: string) =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const { initialBranch } = yield* initRepoWithCommit(cwd);
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const worktreePath = path.join(yield* makeTmpDir("managed-lock-"), name);
    yield* driver.createWorktree({
      cwd,
      path: worktreePath,
      refName: initialBranch,
      newRefName: `feature/${name}`,
    });
    const admin = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
    return { cwd, worktreePath, lockFile: path.join(admin, "locked"), driver };
  });

const gitExit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    return yield* driver.execute({ operation, cwd, args, allowNonZeroExit: true, timeoutMs: 10_000 });
  });

const isRegistered = (cwd: string, worktreePath: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const listed = yield* git(cwd, ["worktree", "list", "--porcelain", "-z"]);
    return listed
      .split("\0")
      .filter((field) => field.startsWith("worktree "))
      .some((field) => path.normalize(field.slice("worktree ".length)) === worktreePath);
  });

const removeThroughPrimitive = (
  driver: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  worktreePath: string,
) =>
  Effect.gen(function* () {
    const remove = yield* prepareLinkedWorktreeRemoval({
      operation,
      cwd,
      worktreePath,
      force: false,
      execute: driver.execute,
      awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
      run: (args) => driver.execute({ operation, cwd, args }),
    });
    return { remove };
  });

it.layer(layerTest)("managed worktree lock", (it) => {
  it.effect("locks a managed checkout once and reports CodeShip's lock afterwards", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, lockFile, driver } = yield* makeCheckout("once");
      const fileSystem = yield* FileSystem.FileSystem;

      const first = yield* ensureManagedWorktreeLock(driver.execute, {
        operation,
        cwd,
        worktreePath,
      });
      const second = yield* ensureManagedWorktreeLock(driver.execute, {
        operation,
        cwd,
        worktreePath,
      });

      assert.deepStrictEqual([first, second], ["locked", "managed"]);
      assert.equal(
        (yield* fileSystem.readFileString(lockFile)).trim(),
        MANAGED_WORKTREE_LOCK_REASON,
      );
    }),
  );

  it.effect("makes git worktree remove -f refuse a locked managed checkout", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, driver } = yield* makeCheckout("remove-force");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* ensureManagedWorktreeLock(driver.execute, { operation, cwd, worktreePath });

      const removed = yield* gitExit(cwd, ["worktree", "remove", "-f", worktreePath]);

      assert.notEqual(removed.exitCode, 0);
      assert.isTrue(yield* fileSystem.exists(worktreePath));
    }),
  );

  it.effect("makes git worktree prune keep a locked managed checkout whose folder is gone", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, driver } = yield* makeCheckout("prune");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* ensureManagedWorktreeLock(driver.execute, { operation, cwd, worktreePath });
      yield* fileSystem.remove(worktreePath, { recursive: true });

      yield* git(cwd, ["worktree", "prune"]);

      assert.isTrue(yield* isRegistered(cwd, worktreePath));
    }),
  );

  it.effect("never replaces or lifts a person's lock", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, lockFile, driver } = yield* makeCheckout("human");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* git(cwd, ["worktree", "lock", "--reason", "keeping this one", worktreePath]);

      const ensured = yield* ensureManagedWorktreeLock(driver.execute, {
        operation,
        cwd,
        worktreePath,
      });
      const released = yield* releaseManagedWorktreeLock(driver.execute, {
        operation,
        cwd,
        worktreePath,
      });

      assert.deepStrictEqual([ensured, released], ["foreign", false]);
      assert.equal((yield* fileSystem.readFileString(lockFile)).trim(), "keeping this one");
    }),
  );

  it.effect("lifts CodeShip's lock on a checkout whose folder is already gone", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, driver } = yield* makeCheckout("gone");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* ensureManagedWorktreeLock(driver.execute, { operation, cwd, worktreePath });
      yield* fileSystem.remove(worktreePath, { recursive: true });

      const released = yield* releaseManagedWorktreeLock(driver.execute, {
        operation,
        cwd,
        worktreePath,
      });
      yield* git(cwd, ["worktree", "prune"]);

      assert.isTrue(released);
      assert.isFalse(yield* isRegistered(cwd, worktreePath));
    }),
  );

  it.effect("keeps CodeShip's lock through the removal check and lifts it only to remove", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, lockFile, driver } = yield* makeCheckout("vetted");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* ensureManagedWorktreeLock(driver.execute, { operation, cwd, worktreePath });

      const { remove } = yield* removeThroughPrimitive(driver, cwd, worktreePath);
      const lockedAfterCheck = yield* fileSystem.exists(lockFile);
      yield* remove;

      assert.isTrue(lockedAfterCheck);
      assert.isFalse(yield* fileSystem.exists(worktreePath));
    }),
  );

  it.effect("still refuses to remove a checkout a person locked", () =>
    Effect.gen(function* () {
      const { cwd, worktreePath, lockFile, driver } = yield* makeCheckout("refused");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* git(cwd, ["worktree", "lock", "--reason", "mine", worktreePath]);

      const result = yield* Effect.result(
        Effect.flatMap(removeThroughPrimitive(driver, cwd, worktreePath), ({ remove }) => remove),
      );

      assert.isTrue(Result.isFailure(result));
      assert.isTrue(yield* fileSystem.exists(worktreePath));
      assert.equal((yield* fileSystem.readFileString(lockFile)).trim(), "mine");
    }),
  );
});
