// @effect-diagnostics nodeBuiltinImport:off - the tests read and write files of a fixture repository.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import { describe, vi } from "vite-plus/test";

import {
  bisectUnderBudget,
  conflictFilesAt,
  furthestPointUnderBudget,
  openUpstreamProbe,
  parseMergeTrees,
  probeMerges,
  resolveRefs,
} from "./upstream-sync-probe.ts";
import { fixtureRepository } from "./upstream-sync-probe.testkit.ts";

const TREE = "a".repeat(40);
const output = (...fields: ReadonlyArray<string>) => Buffer.from(fields.join("\0") + "\0");
const message = (type: string, ...paths: ReadonlyArray<string>) => [
  String(paths.length),
  ...paths,
  type,
  `${type}: ${paths.join(" ")}\n`,
];

describe("parseMergeTrees", () => {
  const clean = ["1", TREE, "", ""];
  const conflicted = ["0", TREE, "a.ts", "", ...message("CONFLICT (contents)", "a.ts"), ""];

  it("reads clean and conflicted merges, where status 1 is clean and 0 has conflicts", () => {
    const none = { tree: TREE, conflicts: [] };
    assert.deepEqual(parseMergeTrees(output(...clean, ...conflicted, ...clean), 3), [
      none,
      { tree: TREE, conflicts: ["a.ts"] },
      none,
    ]);
  });

  it("reads a clean merge with messages", () => {
    const merged = ["1", TREE, "", ...message("Auto-merging", "a.ts"), ""];
    assert.deepEqual(parseMergeTrees(output(...merged), 1), [{ tree: TREE, conflicts: [] }]);
  });

  it("keeps paths that only took part in a conflict out of the count", () => {
    const suggested = message("CONFLICT (directory rename suggested)", "after/a.ts", "before/a.ts");
    const applied = message("Path updated due to directory rename", "after/b.ts", "before/b.ts");
    const fields = ["0", TREE, "after/a.ts", "", ...suggested, ...applied, ""];
    assert.deepEqual(parseMergeTrees(output(...fields), 1), [
      { tree: TREE, conflicts: ["after/a.ts"] },
    ]);
  });

  it("counts the paths of a conflict that has no listed file", () => {
    const split = message("CONFLICT (directory rename unclear split)", "old");
    assert.deepEqual(parseMergeTrees(output("0", TREE, "", ...split, ""), 1), [
      { tree: TREE, conflicts: ["old"] },
    ]);
  });

  it.each([
    ["an unknown status", ["2", TREE, "", ""], 'has status "2"'],
    ["a clean status with conflicts", ["1", TREE, "a.ts", "", ""], "status 1 with 1 conflicts"],
    ["a conflicted status without one", ["0", TREE, "", ""], "status 0 with 0 conflicts"],
    ["no tree", ["1", "", ""], "has no tree"],
    ["a list of files without its end", ["0", TREE, "a.ts"], "is cut off"],
    ["a message without its last path", ["0", TREE, "", "2", "a.ts"], "is cut off"],
    ["a message without a count", ["0", TREE, "", "a.ts", ""], "without a number of paths"],
    ["a message without paths", ["0", TREE, "", "0", "x", "x\n", ""], "number of paths"],
    ...["path", "type", "text"].map((name, empty): [string, Array<string>, string] => {
      const entry = ["a.ts", "CONFLICT (contents)", "text\n"].with(empty, "");
      const fields = ["0", TREE, "", "1", ...entry, ""];
      return [`a message with an empty ${name}`, fields, "has a message with an empty field"];
    }),
    ["a missing merge", [], "merge 1 of 1 is cut off"],
    ["another merge", [...clean, ...clean], "more output follows"],
  ])("refuses %s", (_, fields, problem) => {
    assert.throws(
      () => parseMergeTrees(fields.length === 0 ? Buffer.of() : output(...fields), 1),
      problem,
    );
  });
});

describe("bisectUnderBudget", () => {
  const bisect = Effect.fn(function* (counts: ReadonlyArray<number>, budget: number) {
    const probed: Array<number> = [];
    const commits = yield* bisectUnderBudget(counts.length, budget, (taken) => {
      probed.push(taken);
      return Effect.succeed(counts[taken - 1]!);
    });
    return { commits, probed };
  });

  it.effect("takes everything when the last commit is under budget", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* bisect([9, 9, 2], 2), { commits: 3, probed: [3] });
    }),
  );

  it.effect("finds the furthest commit when counts only grow", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* bisect([0, 1, 1, 3, 5, 8, 9, 9], 3)).commits, 4);
    }),
  );

  it.effect("returns a commit it measured under budget when counts rise and fall", () =>
    Effect.gen(function* () {
      const counts = [1, 7, 7, 2, 9, 1, 9, 9];
      const { commits, probed } = yield* bisect(counts, 2);
      assert.include(probed, commits);
      assert.isAtMost(counts[commits - 1]!, 2);
    }),
  );

  it.effect("takes nothing when the first commit passes the budget, or there is none", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* bisect([4, 5, 6], 3)).commits, 0);
      assert.deepEqual(yield* bisect([], 3), { commits: 0, probed: [] });
    }),
  );
});

describe("a fixture repository", () => {
  it.live("is measured without changing its refs, index, files or objects", () =>
    Effect.gen(function* () {
      const { root, git, commit, state } = fixtureRepository();
      commit({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
      git("checkout", "-q", "-b", "upstream");
      const clean = commit({ "new.txt": "new\n" });
      const one = commit({ "a.txt": "upstream a\n" });
      const two = commit({ "b.txt": "upstream b\n" });
      git("checkout", "-q", "main");
      const fork = commit({ "a.txt": "fork a\n", "b.txt": "fork b\n" });
      const before = state();

      yield* Effect.gen(function* () {
        const branches = ["refs/heads/main", "refs/heads/upstream"];
        assert.deepEqual(yield* resolveRefs(root, branches), [fork, two]);
        const probe = yield* openUpstreamProbe(root);
        const pairs = [clean, one, two].map((theirs) => ({ ours: fork, theirs }));
        const merges = yield* probeMerges(probe, pairs);
        assert.deepEqual(
          merges.map(({ conflicts }) => conflicts),
          [[], ["a.txt"], ["a.txt", "b.txt"]],
        );
        assert.deepEqual(yield* conflictFilesAt(probe, two, fork), ["a.txt", "b.txt"]);
        assert.deepEqual(yield* furthestPointUnderBudget(probe, fork, [clean, one, two], 1), {
          allConflicts: ["a.txt", "b.txt"],
          point: { commit: one, commits: 2, conflicts: ["a.txt"] },
        });
      }).pipe(Effect.scoped);

      assert.deepEqual(state(), before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "conflicts in a deleted file and a moved folder's new file, not in the files that moved",
    () =>
      Effect.gen(function* () {
        const { root, git, commit } = fixtureRepository();
        const text = "one\ntwo\nthree\nfour\n";
        commit({ "gone.ts": "a\n", "before/one.ts": text, "before/two.ts": `${text}five\n` });
        git("checkout", "-q", "-b", "upstream");
        const theirs = commit({ "gone.ts": "b\n", "before/added.ts": "new\n" });
        git("checkout", "-q", "main");
        const ours = commit({
          "gone.ts": null,
          "before/one.ts": null,
          "before/two.ts": null,
          "after/one.ts": text,
          "after/two.ts": `${text}five\n`,
        });

        const conflicts = yield* openUpstreamProbe(root).pipe(
          Effect.flatMap((probe) => conflictFilesAt(probe, theirs, ours)),
          Effect.scoped,
        );

        assert.deepEqual(conflicts, ["after/added.ts", "gone.ts"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  /** Both sides change `a.txt`, and `.git/info/attributes` holds `attributes` for it. */
  const conflictWith = (attributes: string) => {
    const fixture = fixtureRepository();
    const { root, git, commit } = fixture;
    commit({ "a.txt": "a\n" });
    git("checkout", "-q", "-b", "upstream");
    const theirs = commit({ "a.txt": "upstream a\n" });
    git("checkout", "-q", "main");
    const ours = commit({ "a.txt": "fork a\n" });
    NodeFS.writeFileSync(NodePath.join(root, ".git/info/attributes"), `a.txt ${attributes}\n`);
    return { ...fixture, ours, theirs };
  };
  const conflictsIn = (root: string, theirs: string, ours: string) =>
    openUpstreamProbe(root).pipe(
      Effect.flatMap((probe) => conflictFilesAt(probe, theirs, ours)),
      Effect.scoped,
    );

  it.live("never runs a merge driver, which could stage or delete files", () =>
    Effect.gen(function* () {
      const { home, root, git, state, ours, theirs } = conflictWith("merge=stage");
      const ran = NodePath.join(home, "ran").replaceAll("\\", "/");
      git("config", "merge.stage.driver", `echo ran > '${ran}'; git rm -q --cached a.txt; false`);
      const before = state();

      const conflicts = yield* conflictsIn(root, theirs, ours);

      assert.deepEqual(conflicts, ["a.txt"]);
      assert.isFalse(NodeFS.existsSync(ran));
      assert.deepEqual(state(), before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("stays out of the repository a Git hook's variables lead to", () =>
    Effect.gen(function* () {
      const { root, state, ours, theirs } = conflictWith("text");
      const before = state();
      const gitDirectory = NodePath.join(root, ".git");
      vi.stubEnv("GIT_DIR", gitDirectory);
      vi.stubEnv("GIT_INDEX_FILE", NodePath.join(gitDirectory, "index"));
      vi.stubEnv("GIT_OBJECT_DIRECTORY", NodePath.join(gitDirectory, "objects"));

      const conflicts = yield* conflictsIn(root, theirs, ours);

      assert.deepEqual(conflicts, ["a.txt"]);
      assert.deepEqual(state(), before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["GIT_ATTR_SOURCE", "XDG_CONFIG_HOME"])(
    "measures the same whatever attributes %s leads to",
    (name) =>
      Effect.gen(function* () {
        const { home, root, git, commit } = fixtureRepository();
        const text = (first: string, last: string) => `${first}\n2\n3\n4\n5\n${last}\n`;
        commit({ "a.txt": text("1", "6") });
        git("checkout", "-q", "-b", "upstream");
        const theirs = commit({ "a.txt": text("1", "upstream") });
        git("checkout", "-q", "main");
        const ours = commit({ "a.txt": text("fork", "6") });
        // With it, a file that both sides changed is a conflict wherever they changed it.
        const attributes = "* -merge\n";
        const withAttributes = commit({ ".gitattributes": attributes });
        NodeFS.mkdirSync(NodePath.join(home, "git"));
        NodeFS.writeFileSync(NodePath.join(home, "git/attributes"), attributes);
        vi.stubEnv(name, name === "GIT_ATTR_SOURCE" ? withAttributes : home);
        assert.throws(() => git("merge-tree", ours, theirs), /Command failed/);

        const conflicts = yield* conflictsIn(root, theirs, ours);

        assert.deepEqual(conflicts, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reads the repository it is given, whatever Git's variables say", () =>
    Effect.gen(function* () {
      const { home, root, git, commit } = fixtureRepository();
      const known = commit({ "a.txt": "a\n" });
      const other = NodePath.join(home, "other");
      git("clone", "-q", root, other);
      git("-C", other, "commit", "-q", "--allow-empty", "-m", "elsewhere");
      const trace = NodePath.join(root, "trace.txt");
      vi.stubEnv("GIT_DIR", NodePath.join(other, ".git"));
      vi.stubEnv("GIT_TRACE", trace);

      const found = yield* resolveRefs(root, ["refs/heads/main"]);
      yield* openUpstreamProbe(root).pipe(Effect.scoped);

      assert.deepEqual(found, [known]);
      assert.isFalse(NodeFS.existsSync(trace));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(isWindowsHost)("borrows the objects of a repository with any folder name", () =>
    Effect.gen(function* () {
      const { home, root, ours, theirs } = conflictWith("text");
      const odd = NodePath.join(home, 'line\nbreak "quoted" back\\slash');
      NodeFS.renameSync(root, odd);

      assert.deepEqual(yield* conflictsIn(odd, theirs, ours), ["a.txt"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports a commit Git does not know as a failure, not as a clean merge", () =>
    Effect.gen(function* () {
      const { root, commit } = fixtureRepository();
      const known = commit({ "a.txt": "a\n" });
      const failure = yield* conflictsIn(root, "missing", known).pipe(Effect.flip);
      assert.match(failure.message, /^git merge-tree failed with exit code \d+$/);
      assert.match(String(failure.cause), /missing/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  /** A clone that fetches a missing object from its origin when Git asks for one. */
  const partialClone = () => {
    const fixture = fixtureRepository();
    const { home, root, git, commit } = fixture;
    commit({ "a.txt": "a\n" });
    git("checkout", "-q", "-b", "upstream");
    const theirs = commit({ "a.txt": "upstream a\n" });
    git("checkout", "-q", "main");
    const ours = commit({ "a.txt": "fork a\n" });
    git("config", "uploadpack.allowFilter", "true");
    const partial = NodePath.join(home, "partial");
    const url = NodeURL.pathToFileURL(root).href;
    git("clone", "-q", "--no-checkout", "--filter=blob:none", url, partial);
    const objects = () => git("-C", partial, "count-objects", "-v");
    return { commit, partial, objects, ours, theirs };
  };

  it.live("fails in a partial clone instead of fetching a file it lacks", () =>
    Effect.gen(function* () {
      const { partial, objects, ours, theirs } = partialClone();
      const before = objects();

      const failure = yield* conflictsIn(partial, theirs, ours).pipe(Effect.flip);

      assert.match(failure.message, /^git merge-tree failed/);
      assert.strictEqual(objects(), before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails in a partial clone instead of fetching a commit it lacks", () =>
    Effect.gen(function* () {
      const { commit, partial, objects } = partialClone();
      const missing = commit({ "a.txt": "newer a\n" });
      const ref = NodePath.join(partial, ".git/refs/remotes/upstream/main");
      NodeFS.mkdirSync(NodePath.dirname(ref), { recursive: true });
      NodeFS.writeFileSync(ref, `${missing}\n`);
      const before = objects();

      const failure = yield* resolveRefs(partial, ["refs/remotes/upstream/main"]).pipe(Effect.flip);

      assert.match(failure.message, /^git show-ref failed/);
      assert.strictEqual(objects(), before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
