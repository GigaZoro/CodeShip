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
  anchorAmong,
  bisectUnderBudget,
  conflictFilesAt,
  furthestPointUnderBudget,
  openUpstreamProbe,
  parseMergeTrees,
  parseStructuralCommits,
  probeGit,
  probeMerges,
  resolveCommits,
  settledGreenAnchor,
  structuralCommits,
  upstreamCommits,
  type UpstreamCommit,
} from "./upstream-sync-probe.ts";
import { fixtureRepository, servicesWithGitHub } from "./upstream-sync-probe.testkit.ts";

const TREE = "a".repeat(40);
const output = (...fields: ReadonlyArray<string>) => Buffer.from(fields.join("\0") + "\0");
/** Stage 1 is the base's version of a file, 2 is ours and 3 is theirs. */
const stages = (file: string, ...found: ReadonlyArray<1 | 2 | 3>) =>
  found.map((stage) => `100644 ${"b".repeat(40)} ${stage}\t${file}`);
const message = (type: string, ...paths: ReadonlyArray<string>) => [
  String(paths.length),
  ...paths,
  type,
  `${type}: ${paths.join(" ")}\n`,
];

describe("parseMergeTrees", () => {
  const clean = ["1", TREE, "", ""];
  const contents = [...stages("a.ts", 1, 2, 3), "", ...message("CONFLICT (contents)", "a.ts"), ""];
  const conflicted = ["0", TREE, ...contents];

  it("reads clean and conflicted merges, where status 1 is clean and 0 has conflicts", () => {
    assert.deepEqual(parseMergeTrees(output(...clean, ...conflicted, ...clean), 3), [
      { tree: TREE, conflicts: [], deletedByOurs: [] },
      { tree: TREE, conflicts: ["a.ts"], deletedByOurs: [] },
      { tree: TREE, conflicts: [], deletedByOurs: [] },
    ]);
  });

  it("reads a clean merge with messages", () => {
    const merged = ["1", TREE, "", ...message("Auto-merging", "a.ts"), ""];
    assert.deepEqual(parseMergeTrees(output(...merged), 1), [
      { tree: TREE, conflicts: [], deletedByOurs: [] },
    ]);
  });

  it("keeps paths that only took part in the conflict of a listed file out of the conflicts", () => {
    const moved = message("CONFLICT (directory rename suggested)", "after/a.ts", "before/a.ts");
    const fields = ["0", TREE, ...stages("after/a.ts", 3), "", ...moved, ""];
    assert.deepEqual(parseMergeTrees(output(...fields), 1), [
      { tree: TREE, conflicts: ["after/a.ts"], deletedByOurs: [] },
    ]);
  });

  it("counts the paths of a conflict that has no listed file", () => {
    const split = message("CONFLICT (directory rename unclear split)", "old");
    assert.deepEqual(parseMergeTrees(output("0", TREE, "", ...split, ""), 1)[0]?.conflicts, [
      "old",
    ]);
  });

  it.each([
    ["an unknown status", ["2", TREE, "", ""], 'has status "2"'],
    [
      "a clean status with conflicts",
      ["1", TREE, ...stages("a.ts", 1, 2, 3), "", ""],
      "status 1 with 1 conflicts",
    ],
    ["a conflicted status without one", ["0", TREE, "", ""], "status 0 with 0 conflicts"],
    ["no tree", ["1", "", ""], "has no tree"],
    ["a file without its stage", ["0", TREE, "a.ts", "", ""], "lists a file without its stage"],
    ["a list of files without its end", ["0", TREE, ...stages("a.ts", 1)], "is cut off"],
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

describe("anchorAmong", () => {
  const HOUR = 60 * 60 * 1000;
  const now = 1_000 * HOUR;
  const commit = (
    sha: string,
    ageHours: number,
    checks: UpstreamCommit["checks"],
    text = sha,
  ): UpstreamCommit => ({ sha, committedAt: now - ageHours * HOUR, checks, message: text });

  it("takes the newest green commit that is at least 6 hours old", () => {
    const commits = [
      commit("fresh", 5, "green"),
      commit("pending", 6, "pending"),
      commit("failed", 7, "failed"),
      commit("settled", 8, "green"),
      commit("older", 9, "green"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "settled");
  });

  it("falls back to the newest settled commit when none has checks", () => {
    const commits = [commit("fresh", 1, "none"), commit("b", 7, "none"), commit("a", 8, "none")];
    assert.strictEqual(anchorAmong(commits, now, true)?.sha, "b");
  });

  it("takes no commit without checks when upstream has some", () => {
    assert.isNull(anchorAmong([commit("b", 7, "none"), commit("a", 8, "failed")], now, false));
  });

  it.each([
    ["its hash", "fix: undo\n\nThis reverts commit abcdef1."],
    ["its pull request", "Revert it (#13)\n\nReverts #12"],
    ["its pull request in upstream's repository", "Revert it (#13)\n\nReverts pingdotgg/t3code#12"],
    ["its title and pull request", 'Revert "feat: new list (#12)" (#13)'],
    ["its title alone", 'Revert "feat: new list"'],
    ["its pull request after a conventional prefix", "revert: feat: new list (#12) (#13)"],
    ["several pull requests in the subject", "revert(web): quicker lists (#11, #12) (#13)"],
    ["its pull request, with no number of its own", "revert(web): quicker lists (#12)"],
    ["its title after a conventional prefix", "revert(web): feat: new list (#13)"],
    ["its title without its own prefix", "revert: new list (#13)"],
    [
      "its number, whatever branch commit its text names",
      "Revert it (#12) (#13)\n\nThis reverts commit 1234567.",
    ],
  ])("skips a commit a later one reverts by %s", (_, text) => {
    const commits = [
      commit("fedcba9", 1, "green", text),
      commit("abcdef1234", 7, "green", "feat: new list (#12)"),
      commit("before", 8, "green"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "before");
  });

  it("keeps a commit that a later one names without reverting it", () => {
    const commits = [
      commit("later", 1, "green", "fix: finish the list of #12 (#13)"),
      commit("named", 7, "green", "feat: new list (#12)"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "named");
  });

  const twins = [
    commit("second", 7, "green", "Fix (#2)"),
    commit("first", 8, "green", "Fix (#1)"),
    commit("before", 9, "green"),
  ];

  it("keeps a commit that shares its title with the reverted one", () => {
    const [second, ...older] = twins;
    const revert = commit("revert", 1, "green", 'Revert "Fix (#2)" (#3)');
    const commits = [revert, second!, ...older];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "first");
  });

  it("skips the commit a revert names when a newer one shares its title", () => {
    const revert = commit("revert", 1, "green", 'Revert "Fix (#1)" (#3)');
    const [second, ...older] = twins;
    const commits = [revert, { ...second!, checks: "failed" as const }, ...older];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "before");
  });

  it("skips every commit an unnumbered revert title could mean", () => {
    const commits = [commit("revert", 1, "green", 'Revert "Fix"'), ...twins];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "before");
  });

  it.each([
    ["the revert has none of its own", "revert: Fix (#1)"],
    ["the revert has one of its own", "revert: Fix (#1) (#3)"],
    ["the revert only quotes it", 'Revert "Fix (#1)"'],
  ])("skips only the commit whose number ends the title when %s", (_, text) => {
    const commits = [commit("revert", 1, "green", text), ...twins];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "second");
  });

  it("keeps the commits that share a title with one that a revert names by an older number", () => {
    const commits = [commit("revert", 1, "green", 'Revert "Fix (#9)" (#10)'), ...twins];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "second");
  });

  it.each([
    ["quotes at its end", 'feat: use "strict"', 'revert: use "strict" (#13)'],
    ["quotes at its start", 'feat: "strict" mode', 'revert: "strict" mode (#13)'],
    ["quotes at both ends", 'feat: "a" and "b"', 'revert: "a" and "b" (#13)'],
    ["quotes within a quoted title", 'feat: use "strict"', 'Revert "feat: use "strict"" (#13)'],
    ["an issue's number at its end", "fix: list (#77)", 'Revert "fix: list (#77)" (#13)'],
    ["an issue's number within it", "fix: list of #77", 'Revert "fix: list of #77" (#13)'],
  ])("skips a reverted commit whose title has %s", (_, title, text) => {
    const commits = [
      commit("revert", 1, "green", text),
      commit("reverted", 7, "green", `${title} (#12)`),
      commit("before", 8, "green"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "before");
  });

  it.each([
    ["its number", 'Revert "fix: finish #11 (#12)" (#13)'],
    ["its title", 'Revert "fix: finish #11" (#13)'],
    ["its hash", 'Revert "fix: finish #11 (#12)" (#13)\n\nThis reverts commit abcdef1.'],
  ])("keeps a commit that only the title of the one reverted by %s mentions", (_, text) => {
    const commits = [
      commit("revert", 1, "green", text),
      commit("abcdef1", 7, "green", "fix: finish #11 (#12)"),
      commit("mentioned", 8, "green", "feat: list (#11)"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "mentioned");
  });

  it("keeps a commit whose title differs from the reverted one in its prefix", () => {
    const commits = [
      commit("revert", 1, "green", 'Revert "feat: list" (#13)'),
      commit("other", 7, "green", "fix: list (#12)"),
      commit("reverted", 8, "green", "feat: list (#11)"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "other");
  });

  it("keeps a commit whose number only another repository's revert names", () => {
    const text = 'Revert "Fix" upstream of us (#3)\n\nReverts another/project#2';
    assert.strictEqual(
      anchorAmong([commit("revert", 1, "green", text), ...twins], now, false)?.sha,
      "second",
    );
  });

  it.each([
    ["hash", "This reverts commit 1234567890."],
    ["pull request", "Reverts #9"],
  ])("keeps commits that share a title with an older one whose %s the revert names", (_, body) => {
    const revert = commit("revert", 1, "green", `Revert "Fix" (#3)\n\n${body}`);
    assert.strictEqual(anchorAmong([revert, ...twins], now, false)?.sha, "second");
  });

  it.each([
    ["by its hash", "Reland\n\nThis reverts commit bbb2222."],
    ["by a title that two reverts share", 'Revert "Revert "Fix""'],
  ])("skips a reverted commit also when that revert was reverted %s", (_, reland) => {
    const commits = [
      commit("ddd4444", 1, "green", reland),
      commit("ccc3333", 2, "green", 'Revert "Fix"\n\nThis reverts commit aaa1111.'),
      commit("bbb2222", 3, "green", 'Revert "Fix"\n\nThis reverts commit abb1111.'),
      commit("abb1111", 7, "green", "Fix"),
      commit("aaa1111", 8, "failed", "Fix"),
      commit("before", 9, "green"),
    ];
    assert.strictEqual(anchorAmong(commits, now, false)?.sha, "before");
  });
});

describe("parseStructuralCommits", () => {
  const [MOVED, SMALL, SPLIT] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
  /** Git puts a line break before the first status of a commit. */
  const record = (sha: string, [first = [], ...entries]: ReadonlyArray<ReadonlyArray<string>>) => [
    `${sha}\x1fsubject`,
    ...first.with(0, `\n${first[0]}`),
    ...entries.flat(),
  ];
  const parse = (...records: ReadonlyArray<ReadonlyArray<string>>) =>
    parseStructuralCommits(records.flat());

  it("keeps mass moves and splits, and drops ordinary commits", () => {
    const moves = Array.from({ length: 10 }, (_, i) => ["R100", `old/${i}.ts`, `new/${i}.ts`]);
    const structural = parse(
      record(MOVED, moves),
      record(SMALL, [
        ["M", "a.ts"],
        ["R090", "b.ts", "c.ts"],
        ["A", "d.ts"],
      ]),
      record(SPLIT, [
        ["M", "ui/ChatView.tsx"],
        ["A", "ui/ChatView/Header.tsx"],
        ["A", "ui/ChatView.logic.ts"],
        ["A", "ui/ChatViewFooter.tsx"],
      ]),
    );
    assert.deepEqual(structural, [
      { sha: MOVED, subject: "subject", renamed: 10, added: 0, deleted: 0, split: [] },
      {
        sha: SPLIT,
        subject: "subject",
        renamed: 0,
        added: 3,
        deleted: 0,
        split: ["ui/ChatView.tsx"],
      },
    ]);
  });

  it.each([
    ["only the file whose whole name they share", "Widget.logic", ["Widget.logic.ts"]],
    ["both files they could come from", "Widget", ["Widget.ts", "Widget.tsx"]],
  ])("finds that parts split %s", (_, folder, split) => {
    const changed = ["Widget.ts", "Widget.tsx", "Widget.logic.ts"].map((file) => ["M", file]);
    const parts = ["A", "B", "C"].map((part) => ["A", `${folder}/${part}.ts`]);
    assert.deepEqual(parse(record(SPLIT, [...changed, ...parts]))[0]?.split, split);
  });
});

describe("a fixture repository", () => {
  const LINES = Array.from({ length: 30 }, (_, line) => `export const value${line} = ${line};\n`);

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
        assert.deepEqual(yield* resolveCommits(root, ["main", "upstream"]), [fork, two]);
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
        assert.deepEqual(yield* structuralCommits(probe, `${fork}..${two}`), []);
      }).pipe(Effect.scoped);

      assert.deepEqual(state(), before);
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

  it.live.each([
    ["GIT_ATTR_SOURCE names", (_: string, commit: string) => ["GIT_ATTR_SOURCE", commit]],
    ["the user keeps", (home: string) => ["XDG_CONFIG_HOME", home]],
  ] as const)("measures the same whatever attributes %s", ([, variable]) =>
    Effect.gen(function* () {
      const attributes = "* -diff conflict-marker-size=17\n";
      const { home, root, git, commit, ours, theirs } = conflictWith("text");
      git("checkout", "-q", "--detach");
      const withAttributes = commit({ ".gitattributes": attributes });
      NodeFS.mkdirSync(NodePath.join(home, "git"));
      NodeFS.writeFileSync(NodePath.join(home, "git/attributes"), attributes);
      const measure = Effect.gen(function* () {
        const probe = yield* openUpstreamProbe(root);
        const lines = yield* probeGit(probe, ["diff", "--numstat", theirs, ours]);
        const [merge] = yield* probeMerges(probe, [{ ours, theirs }]);
        return { lines: lines.toString(), tree: merge?.tree };
      }).pipe(Effect.scoped);
      const before = yield* measure;
      const [name, value] = variable(home, withAttributes);
      vi.stubEnv(name!, value);

      const after = yield* measure;

      assert.strictEqual(before.lines, "1\t1\ta.txt\n");
      assert.deepEqual(after, before);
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

      const found = yield* resolveCommits(root, ["main"]);
      yield* openUpstreamProbe(root).pipe(Effect.scoped);

      assert.deepEqual(found, [known]);
      assert.isFalse(NodeFS.existsSync(trace));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reads a whole message that holds the character between a commit's fields", () =>
    Effect.gen(function* () {
      const { root, commit } = fixtureRepository();
      const message = "Revert the example\x1fnotes\n\nThis reverts commit abcdef1.";
      const newest = commit({ "a.txt": "a\n" }, message);
      const [read] = yield* openUpstreamProbe(root).pipe(
        Effect.flatMap((probe) => upstreamCommits(probe, newest, { limit: 1 })),
        Effect.scoped,
      );
      assert.strictEqual(read?.message.trim(), message);
    }).pipe(Effect.provide(servicesWithGitHub(() => null))),
  );

  it.live("lists as deleted by ours only the files that ours has no version of", () =>
    Effect.gen(function* () {
      const { root, git, commit } = fixtureRepository();
      const text = (last: string) => `${LINES.slice(0, 9).join("")}${last}\n`;
      const names = ["gone", "gone-moved", "gone-replaced", "edited", "link", "moved"];
      const base = commit(Object.fromEntries(names.map((name) => [`${name}.ts`, text(name)])));
      git("checkout", "-q", "-b", "upstream");
      const theirs = commit({
        ...Object.fromEntries(names.map((name) => [`${name}.ts`, text(`their ${name}`)])),
        "gone-moved.ts": null,
        "after/gone-moved.ts": text("their gone-moved"),
        "gone-replaced.ts": null,
        "after/gone-replaced.ts": text("their gone-replaced"),
      });
      git("checkout", "-q", "main");
      const target = git("rev-parse", `${base}:gone.ts`);
      // Staged alone, for a file system without links.
      git("update-index", "--cacheinfo", `120000,${target},link.ts`);
      git("commit", "-q", "-m", "link");
      git("checkout", "-q", "--detach");
      const ours = git("rev-parse", "HEAD");
      assert.include(git("ls-tree", ours, "link.ts"), "120000");
      git("rm", "-q", "--cached", "gone.ts", "gone-moved.ts", "gone-replaced.ts", "moved.ts");
      const add = (file: string, content: string) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, file), content);
        git("add", file);
      };
      add("edited.ts", text("our edited"));
      add("ours/moved.ts", text("our moved"));
      add("after/gone-replaced.ts", "a file of our own\n");
      git("commit", "-q", "-m", "ours");

      const [merge] = yield* openUpstreamProbe(root).pipe(
        Effect.flatMap((probe) => probeMerges(probe, [{ ours: git("rev-parse", "HEAD"), theirs }])),
        Effect.scoped,
      );

      assert.deepEqual(merge?.deletedByOurs, ["after/gone-moved.ts", "gone.ts"]);
      assert.includeMembers(
        [...merge!.conflicts],
        ["after/gone-replaced.ts", "edited.ts", "link.ts", "ours/moved.ts"],
      );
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

      const failure = yield* resolveCommits(partial, ["upstream/main"]).pipe(Effect.flip);

      assert.match(failure.message, /^git rev-parse failed/);
      assert.strictEqual(objects(), before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("finds a split file when Git shows one part as the file renamed", () =>
    Effect.gen(function* () {
      const { root, git, commit } = fixtureRepository();
      const part = (from: number, to: number) => LINES.slice(from, to).join("");
      const base = commit({ "ChatView.tsx": part(0, 30) });
      git("checkout", "-q", "-b", "upstream");
      const split = commit({
        "ChatView.tsx": null,
        "ChatView/Body.tsx": part(0, 24),
        "ChatView/Header.tsx": part(24, 26),
        "ChatView/Footer.tsx": part(26, 28),
        "ChatView/Menu.tsx": part(28, 30),
      });

      const found = yield* openUpstreamProbe(root).pipe(
        Effect.flatMap((probe) => structuralCommits(probe, `${base}..${split}`)),
        Effect.scoped,
      );

      assert.deepEqual(found, [
        {
          sha: split,
          subject: "change files",
          renamed: 1,
          added: 3,
          deleted: 0,
          split: ["ChatView.tsx"],
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reads moved files whose names look like a commit's header", () =>
    Effect.gen(function* () {
      const { root, git, commit } = fixtureRepository();
      const base = commit({ "a.txt": "a\n" });
      const blob = git("rev-parse", "HEAD:a.txt");
      const names = (start: string) => Array.from({ length: 10 }, (_, i) => `${start}\x1f${i}`);
      const [before, after] = [names("b".repeat(40)), names("\x01")];
      // Staged alone, for a file system that has no such names. Git for Windows refuses even that without this setting.
      git("config", "core.protectNTFS", "false");
      const add = (files: ReadonlyArray<string>) =>
        files.flatMap((file) => ["--add", "--cacheinfo", `100644,${blob},${file}`]);
      git("update-index", ...add(before));
      git("commit", "-q", "-m", "add");
      git("update-index", ...add(after), "--force-remove", ...before);
      git("commit", "-q", "-m", "move");

      const found = yield* openUpstreamProbe(root).pipe(
        Effect.flatMap((probe) => structuralCommits(probe, `${base}..${git("rev-parse", "HEAD")}`)),
        Effect.scoped,
      );

      assert.deepEqual(
        found.map(({ subject, renamed }) => [subject, renamed]),
        [["move", 10]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reads a commit whose subject is not UTF-8", () =>
    Effect.gen(function* () {
      const { home, root, git, commit } = fixtureRepository();
      const names = Array.from({ length: 10 }, (_, i) => `${i}.ts`);
      const base = commit(Object.fromEntries(names.map((name) => [name, `${name}\n`])));
      NodeFS.mkdirSync(NodePath.join(root, "moved"));
      git("mv", ...names, "moved");
      git("commit", "-q", "-m", "move cafe");
      // `git commit` would turn the message into UTF-8 itself.
      const raw = NodePath.join(home, "commit");
      const text = git("cat-file", "commit", "HEAD").replace("move cafe", "move caf\xe9\n");
      NodeFS.writeFileSync(raw, Buffer.from(text, "latin1"));
      const moved = git("hash-object", "-t", "commit", "-w", raw);

      const found = yield* openUpstreamProbe(root).pipe(
        Effect.flatMap((probe) => structuralCommits(probe, `${base}..${moved}`)),
        Effect.scoped,
      );

      assert.deepEqual(
        found.map((move) => [move.subject, move.renamed]),
        [["move caf\ufffd", 10]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const PENDING = 301;
  const pendingRepository = (pending = PENDING) => {
    const { root, git, commit, fill } = fixtureRepository();
    const base = commit({ "a.txt": "a\n" });
    git("branch", "upstream");
    fill("upstream", pending, 7);
    const newest = git("rev-parse", "upstream");
    const oldest = git("rev-parse", `upstream~${pending - 1}`);
    const anchorSearch = openUpstreamProbe(root).pipe(
      Effect.flatMap((probe) =>
        upstreamCommits(probe, newest, { limit: pending + 1 }).pipe(
          Effect.flatMap((recent) => settledGreenAnchor(probe, base, newest, recent)),
        ),
      ),
      Effect.scoped,
    );
    return { anchorSearch, base, newest, oldest };
  };

  it.live.each([
    ["failed", "FAILURE"],
    ["unchecked", null],
  ] as const)("searches past the first page of %s commits for an anchor", ([, state]) =>
    Effect.gen(function* () {
      const { anchorSearch, oldest } = pendingRepository();
      const github = servicesWithGitHub((sha) => (sha === oldest ? "SUCCESS" : state));
      const { anchor, searched } = yield* anchorSearch.pipe(Effect.provide(github));
      assert.deepEqual([anchor?.sha, searched.length], [oldest, PENDING]);
    }),
  );

  it.live("says it searched everything when no pending commit is an anchor", () =>
    Effect.gen(function* () {
      const { anchorSearch } = pendingRepository();
      const github = servicesWithGitHub(() => "FAILURE");
      const { anchor, searched } = yield* anchorSearch.pipe(Effect.provide(github));
      assert.deepEqual([anchor, searched.length], [null, PENDING]);
    }),
  );

  it.live.each(["oldest", "base"] as const)(
    "takes no unchecked commit when only the %s one has checks",
    (checked) =>
      Effect.gen(function* () {
        const { anchorSearch, ...commits } = pendingRepository(2);
        const github = servicesWithGitHub((sha) => (sha === commits[checked] ? "FAILURE" : null));
        const { anchor } = yield* anchorSearch.pipe(Effect.provide(github));
        assert.isNull(anchor);
      }),
  );

  it.live("takes the newest settled commit when upstream has no checks at all", () =>
    Effect.gen(function* () {
      const { anchorSearch, newest } = pendingRepository(1);
      const { anchor } = yield* anchorSearch.pipe(Effect.provide(servicesWithGitHub(() => null)));
      assert.strictEqual(anchor?.sha, newest);
    }),
  );

  it.live("fails when GitHub leaves a commit out, which does not mean it has no checks", () =>
    Effect.gen(function* () {
      const { anchorSearch, newest } = pendingRepository();
      const github = servicesWithGitHub((sha) => (sha === newest ? undefined : null));
      const failure = yield* anchorSearch.pipe(Effect.provide(github), Effect.flip);
      assert.match(String(failure), /gh api failed/);
    }),
  );
});
