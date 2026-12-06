// @effect-diagnostics nodeBuiltinImport:off -- Real git repositories in temp folders are the fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { pushedPast, type SupersededHeadGit } from "./supersededHead.ts";

/** A checkout on `cs/work` whose first commit is pushed to a bare remote. */
const makeCheckout = () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "superseded-head-")),
  );
  const remote = NodePath.join(root, "remote.git");
  const work = NodePath.join(root, "work");
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
  run(root, "init", "-q", "--bare", remote);
  run(root, "init", "-q", "-b", "main", work);
  const git = (...args: ReadonlyArray<string>) => run(work, ...args);
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("remote", "add", "origin", remote);
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "cs/work");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("push", "-q", "origin", "cs/work");
  const read: SupersededHeadGit = (args) =>
    Effect.sync(() => {
      try {
        return run(work, ...args);
      } catch {
        return null;
      }
    });
  return {
    git,
    read,
    head: git("rev-parse", "HEAD"),
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
};

describe("pushedPast", () => {
  it.effect("finds the pushed commit that builds on the task's HEAD", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("commit", "-q", "--allow-empty", "-m", "second");
      checkout.git("push", "-q", "origin", "cs/work");

      const tip = yield* pushedPast(checkout.read, { branch: "cs/work", head: checkout.head });

      assert.equal(tip, checkout.git("rev-parse", "HEAD"));
    }),
  );

  it.effect("ignores a commit made but not pushed", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("commit", "-q", "--allow-empty", "-m", "second");

      const tip = yield* pushedPast(checkout.read, { branch: "cs/work", head: checkout.head });

      assert.isUndefined(tip);
    }),
  );

  it.effect("ignores a push of another branch that contains the task's HEAD", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("checkout", "-q", "-b", "cs/other");
      checkout.git("commit", "-q", "--allow-empty", "-m", "elsewhere");
      checkout.git("push", "-q", "origin", "cs/other", "HEAD:main");

      const tip = yield* pushedPast(checkout.read, { branch: "cs/work", head: checkout.head });

      assert.isUndefined(tip);
    }),
  );

  it.effect("ignores a force push that dropped the task's HEAD", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();
      checkout.git("reset", "-q", "--hard", "main");
      checkout.git("commit", "-q", "--allow-empty", "-m", "rewritten");
      checkout.git("push", "-q", "--force", "origin", "cs/work");

      const tip = yield* pushedPast(checkout.read, { branch: "cs/work", head: checkout.head });

      assert.isUndefined(tip);
    }),
  );

  it.effect("ignores a branch nobody pushed", () =>
    Effect.gen(function* () {
      using checkout = makeCheckout();

      const tip = yield* pushedPast(checkout.read, { branch: "cs/never", head: checkout.head });

      assert.isUndefined(tip);
    }),
  );
});
