import { GitCommandError, type GitCommandFailureReason } from "@t3tools/contracts/git";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { GIT_REMOTE_UNREACHABLE_DETAIL } from "../vcs/GitVcsDriverCore.ts";
import { findRemoteCopy } from "./remoteBranches.ts";

const COMMIT = "a".repeat(40);
const MAIN_TIP = "b".repeat(40);
const FEATURE_TIP = "c".repeat(40);

const failWith = (reason?: GitCommandFailureReason, detail = "failed") =>
  Effect.fail(
    new GitCommandError({
      operation: "test.remoteBranches",
      command: "git",
      cwd: "/checkout",
      detail,
      ...(reason === undefined ? {} : { reason }),
    }),
  );

/**
 * A repository with one remote, `origin`, that has `feature` and `main`. Neither tip is known here
 * until its branch is fetched, unless `known` names it.
 */
const fakeRepository = (options: {
  readonly name: string;
  readonly listing?: () => Effect.Effect<void, GitCommandError>;
  readonly fetch?: (branch: string) => Effect.Effect<void, GitCommandError>;
  readonly known?: ReadonlyArray<string>;
  readonly holding?: ReadonlyArray<string>;
}) => {
  const known = new Set(options.known);
  const calls = { listings: 0, fetches: [] as string[] };
  const output = (stdout: string, exitCode = 0) =>
    Effect.succeed({
      exitCode: ChildProcessSpawner.ExitCode(exitCode),
      stdout,
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  const driver = {
    execute: ({ args }) =>
      Effect.suspend(() => {
        if (args[0] === "remote") return output("origin\n");
        if (args[0] === "for-each-ref") return output("");
        if (args[0] === "rev-parse") return output(`/${options.name}/.git\n`);
        const tip = args.at(-1)!;
        if (!known.has(tip)) return output("", 128);
        return output("", options.holding?.includes(tip) === true ? 0 : 1);
      }),
    executeRemote: () =>
      Effect.suspend(() => {
        calls.listings += 1;
        return (options.listing?.() ?? Effect.void).pipe(
          Effect.andThen(
            output(
              `ref: refs/heads/main\tHEAD\n${MAIN_TIP}\tHEAD\n${FEATURE_TIP}\trefs/heads/feature\n`,
            ),
          ),
        );
      }),
    fetchRemoteTrackingBranch: ({ remoteBranch }) =>
      Effect.suspend(() => {
        calls.fetches.push(remoteBranch);
        return (options.fetch?.(remoteBranch) ?? Effect.void).pipe(
          Effect.tap(() =>
            Effect.sync(() => known.add(remoteBranch === "main" ? MAIN_TIP : FEATURE_TIP)),
          ),
        );
      }),
  } as Partial<GitVcsDriver.GitVcsDriver["Service"]> as GitVcsDriver.GitVcsDriver["Service"];
  const look = (cwd = `/${options.name}`) =>
    findRemoteCopy(driver, { cwd, commit: COMMIT, branch: "feature" });
  return { look, calls };
};

it.effect.each([
  {
    how: "refused the connection",
    listing: () => failWith(undefined, GIT_REMOTE_UNREACHABLE_DETAIL),
  },
  {
    how: "ran into the time limit",
    listing: () => TestClock.adjust("30 seconds").pipe(Effect.andThen(failWith("timed_out"))),
  },
  {
    how: "failed after a long wait, whatever Git calls it",
    listing: () => TestClock.adjust("10 seconds").pipe(Effect.andThen(failWith())),
  },
])("asks a remote that $how again only after ten minutes", ({ how, listing }) =>
  Effect.gen(function* () {
    const silent = fakeRepository({ name: `silent: ${how}`, listing });
    assert.equal((yield* silent.look()).status, "unknown");
    // Another checkout of the repository has the same remote.
    yield* TestClock.adjust("9 minutes");
    assert.equal((yield* silent.look("/another-checkout")).status, "unknown");
    assert.equal(silent.calls.listings, 1);
    // Another repository's remote of that name is another remote.
    const answering = fakeRepository({ name: `answering: ${how}` });
    assert.deepEqual(yield* answering.look(), { status: "none" });
    // The looks in between do not put the next one off.
    yield* TestClock.adjust("1 minute");
    yield* silent.look();
    assert.equal(silent.calls.listings, 2);
  }),
);

it.effect.each(["authentication_failed", "remote_unreachable"] as const)(
  "asks a remote that answered at once with a refusal (%s) again on the next look",
  (reason) =>
    Effect.gen(function* () {
      const refusing = fakeRepository({
        name: `refusing-${reason}`,
        listing: () => TestClock.adjust("9 seconds").pipe(Effect.andThen(failWith(reason))),
      });
      assert.deepEqual(yield* refusing.look(), {
        status: "unknown",
        detail: `reading a remote failed (${reason})`,
      });
      yield* refusing.look();
      assert.equal(refusing.calls.listings, 2);
    }),
);

it.effect("stops fetching from a remote that went silent", () =>
  Effect.gen(function* () {
    const silent = fakeRepository({
      name: "silent-fetch",
      fetch: () => failWith(undefined, GIT_REMOTE_UNREACHABLE_DETAIL),
    });
    assert.equal((yield* silent.look()).status, "unknown");
    assert.deepEqual(silent.calls.fetches, ["feature"]);
  }),
);

it.effect("finds a copy this repository already knows without a fetch", () =>
  Effect.gen(function* () {
    const landed = fakeRepository({ name: "landed", known: [MAIN_TIP], holding: [MAIN_TIP] });
    assert.deepEqual(yield* landed.look(), { status: "found" });
    assert.deepEqual(landed.calls.fetches, []);
  }),
);

it.effect("looks on after a branch that could not be fetched", () =>
  Effect.gen(function* () {
    const oneFails = (holding: ReadonlyArray<string>) =>
      fakeRepository({
        name: "one-fails",
        fetch: (branch) => (branch === "feature" ? failWith() : Effect.void),
        holding,
      }).look();
    assert.deepEqual(yield* oneFails([MAIN_TIP]), { status: "found" });
    assert.deepEqual(yield* oneFails([]), { status: "unknown", detail: "reading a remote failed" });
  }),
);

it.effect("starts no further fetch once a look has taken two minutes", () =>
  Effect.gen(function* () {
    const slow = fakeRepository({
      name: "slow",
      fetch: () => TestClock.adjust("2 minutes"),
      holding: [MAIN_TIP],
    });
    assert.deepEqual(yield* slow.look(), {
      status: "unknown",
      detail: "reading a remote failed (timed_out)",
    });
    assert.deepEqual(slow.calls.fetches, ["feature"]);
    // The branch fetched by then is known, so the next look reaches the one that holds the commit.
    assert.deepEqual(yield* slow.look(), { status: "found" });
  }),
);
