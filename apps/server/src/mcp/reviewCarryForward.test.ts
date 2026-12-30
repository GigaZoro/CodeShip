// @effect-diagnostics nodeBuiltinImport:off -- Real git repositories in temp folders are the fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideReviewCarry, type ReviewGit, supersededReviews } from "./reviewCarryForward.ts";

const makeRepo = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-carry-"));
  const run = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    }).trim();
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), content);
  };
  const commit = (message: string) => {
    run("add", "-A");
    run("commit", "-qm", message);
    return run("rev-parse", "HEAD");
  };
  const git: ReviewGit = (args) =>
    Effect.sync(() => {
      try {
        return run(...args);
      } catch {
        return null;
      }
    });
  run("init", "-q", "-b", "main");
  write("src/a.ts", "export const a = 1;\n");
  write("src/b.ts", "export const b = 1;\n");
  commit("base");
  return { run, write, commit, git, dir };
};

// A change on `feature` reviewed at its head, then main moves and the change is rebased onto it.
const reviewedThenRebased = (movedFile: string, movedContent: string) => {
  const repo = makeRepo();
  repo.run("checkout", "-q", "-b", "feature");
  repo.write("src/feature.ts", 'import { a } from "./a.ts";\nexport const f = a;\n');
  const reviewed = repo.commit("feature");
  repo.run("checkout", "-q", "main");
  repo.write(movedFile, movedContent);
  repo.commit("main moves");
  repo.run("checkout", "-q", "feature");
  repo.run("rebase", "-q", "main");
  return { ...repo, reviewed, head: repo.run("rev-parse", "HEAD") };
};

describe("decideReviewCarry", () => {
  it.effect("carries an unchanged head", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const head = repo.run("rev-parse", "HEAD");
      const decision = yield* decideReviewCarry({
        git: repo.git,
        reviewed: head,
        head,
        baseRef: "main",
      });
      assert.deepEqual(decision, { kind: "carry", rebased: false });
    }),
  );

  it.effect("carries a rebase over files the change neither touches nor imports", () =>
    Effect.gen(function* () {
      const repo = reviewedThenRebased("docs/readme.md", "hello\n");
      const decision = yield* decideReviewCarry({
        git: repo.git,
        reviewed: repo.reviewed,
        head: repo.head,
        baseRef: "main",
      });
      assert.deepEqual(decision, { kind: "carry", rebased: true });
    }),
  );

  it.effect("does not carry a rebase onto a change to a module the change imports", () =>
    Effect.gen(function* () {
      const repo = reviewedThenRebased("src/a.ts", "export const a = 'renamed';\n");
      const decision = yield* decideReviewCarry({
        git: repo.git,
        reviewed: repo.reviewed,
        head: repo.head,
        baseRef: "main",
      });
      assert.equal(decision.kind, "interface");
    }),
  );

  it.effect("does not carry a rebase onto a new file that imports the change's module", () =>
    Effect.gen(function* () {
      const repo = reviewedThenRebased(
        "src/user.ts",
        'import { f } from "./feature.ts";\nexport const u = f;\n',
      );
      const decision = yield* decideReviewCarry({
        git: repo.git,
        reviewed: repo.reviewed,
        head: repo.head,
        baseRef: "main",
      });
      assert.equal(decision.kind, "interface");
    }),
  );

  it.effect("reviews only the delta when a commit was added after the reviewed head", () =>
    Effect.gen(function* () {
      const repo = reviewedThenRebased("docs/readme.md", "hello\n");
      repo.write("src/feature.ts", "export const f = 2;\n");
      const head = repo.commit("fix finding");
      const decision = yield* decideReviewCarry({
        git: repo.git,
        reviewed: repo.reviewed,
        head,
        baseRef: "main",
      });
      assert.deepEqual(decision, { kind: "delta", from: repo.reviewed });
    }),
  );

  it.effect("starts over when a reviewed commit was rewritten", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      repo.run("checkout", "-q", "-b", "feature");
      repo.write("src/feature.ts", "export const f = 1;\n");
      const reviewed = repo.commit("feature");
      repo.write("src/feature.ts", "export const f = 3;\n");
      repo.run("add", "-A");
      repo.run("commit", "-q", "--amend", "-m", "feature");
      const head = repo.run("rev-parse", "HEAD");
      const decision = yield* decideReviewCarry({ git: repo.git, reviewed, head, baseRef: "main" });
      assert.equal(decision.kind, "full");
    }),
  );

  it.effect("requires a full review when a dependency read fails or is truncated", () =>
    Effect.gen(function* () {
      const repo = reviewedThenRebased("src/a.ts", "export const a = 'renamed';\n");
      const truncatedGit: ReviewGit = (args) =>
        args[0] === "show" ? Effect.succeed(null) : repo.git(args);
      const decision = yield* decideReviewCarry({
        git: truncatedGit,
        reviewed: repo.reviewed,
        head: repo.head,
        baseRef: "main",
      });
      assert.equal(decision.kind, "full");
    }),
  );

  it.effect("requires a full review when a code file exceeds the comparison byte limit", () =>
    Effect.gen(function* () {
      const padding = `// ${"x".repeat(260 * 1024)}\n`;

      const largeFeature = makeRepo();
      largeFeature.run("checkout", "-q", "-b", "feature");
      largeFeature.write(
        "src/feature.ts",
        `${padding}import { a } from "./a.ts";\nexport const f = a;\n`,
      );
      const reviewed = largeFeature.commit("large feature");
      largeFeature.run("checkout", "-q", "main");
      largeFeature.write("src/a.ts", "export const a = 'renamed';\n");
      largeFeature.commit("main moves");
      largeFeature.run("checkout", "-q", "feature");
      largeFeature.run("rebase", "-q", "main");
      const featureDecision = yield* decideReviewCarry({
        git: largeFeature.git,
        reviewed,
        head: largeFeature.run("rev-parse", "HEAD"),
        baseRef: "main",
      });
      assert.equal(featureDecision.kind, "full");

      const largeMoved = reviewedThenRebased(
        "src/user.ts",
        `${padding}import { f } from "./feature.ts";\nexport const u = f;\n`,
      );
      const movedDecision = yield* decideReviewCarry({
        git: largeMoved.git,
        reviewed: largeMoved.reviewed,
        head: largeMoved.head,
        baseRef: "main",
      });
      assert.equal(movedDecision.kind, "full");
    }),
  );
});

describe("supersededReviews", () => {
  const oldHead = "a".repeat(40);
  const newHead = "b".repeat(40);
  const review = (
    id: string,
    head: string | undefined,
    overrides: { readonly part?: number; readonly status?: "running" | "completed" } = {},
  ) => ({
    id,
    origin: "app_owned" as const,
    status: overrides.status ?? ("running" as const),
    review: { part: overrides.part ?? 1, round: 1, ...(head === undefined ? {} : { head }) },
  });

  it("picks the same part's running reviews of an older HEAD once a newer HEAD is reviewed", () => {
    const fresh = review("fresh", newHead);
    const stale = review("stale", oldHead);
    const tasks = [
      stale,
      fresh,
      review("same-head", newHead),
      review("finished", oldHead, { status: "completed" }),
      review("other-part", oldHead, { part: 2 }),
      { ...review("other-item", oldHead), workKey: "AB#42" },
      review("head-unread", undefined),
      { id: "not-a-review", origin: "app_owned" as const, status: "running" as const },
    ];

    assert.deepStrictEqual(
      supersededReviews(tasks, fresh).map((task) => task.id),
      ["stale"],
    );
  });

  it("picks nothing when the new review's HEAD was never read", () => {
    const tasks = [review("stale", oldHead), review("fresh", undefined)];

    assert.deepStrictEqual(supersededReviews(tasks, tasks[1]!), []);
  });

  it("ignores reviews recorded against a different checkout worktree", () => {
    const fresh = {
      ...review("fresh", newHead),
      review: { part: 1, round: 1, head: newHead, worktree: "/repo-a" },
    };
    const otherCheckout = {
      ...review("other-checkout", oldHead),
      review: { part: 1, round: 1, head: oldHead, worktree: "/repo-b" },
    };
    const sameCheckout = {
      ...review("same-checkout", oldHead),
      review: { part: 1, round: 1, head: oldHead, worktree: "/repo-a" },
    };

    assert.deepStrictEqual(
      supersededReviews([otherCheckout, sameCheckout, fresh], fresh).map((task) => task.id),
      ["same-checkout"],
    );
  });
});
