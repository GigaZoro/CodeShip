// @effect-diagnostics nodeBuiltinImport:off - these fixtures observe native filesystem paths or Node child process behavior directly.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { layerChildProcessSpawner } from "../process/childProcessSpawner.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import {
  layerTest,
  makeTmpDir,
  writeTextFile,
  git,
  gitHasAttrSource,
  initRepoWithCommit,
  layerServerConfig,
  makeSuccessfulHandle,
} from "./GitVcsDriverCore.testkit.ts";

// On Windows a merge driver killed with its Git resets its connection.
const ignoreKilledDriverReset = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ECONNRESET") throw error;
};

// notes.md changes on both branches, so merging feature into main runs the `notes` merge driver.
const commitDivergedNotes = (cwd: string, driverCommand: string) =>
  Effect.gen(function* () {
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["branch", "-M", "main"]);
    yield* git(cwd, ["config", "merge.notes.driver", driverCommand]);
    yield* writeTextFile(cwd, ".gitattributes", "notes.md merge=notes\n");
    yield* writeTextFile(cwd, "notes.md", "old\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "notes"]);
    yield* git(cwd, ["switch", "-c", "feature"]);
    yield* writeTextFile(cwd, "notes.md", "feature\nold\n");
    yield* writeTextFile(cwd, "feature.txt", "feature\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "feature"]);
    yield* git(cwd, ["switch", "main"]);
    yield* writeTextFile(cwd, "notes.md", "main\nold\n");
    yield* git(cwd, ["commit", "-am", "main"]);
    yield* git(cwd, ["switch", "feature"]);
  });

type HistoryStep =
  | { readonly args: ReadonlyArray<string> }
  | { readonly files: Record<string, string> };
const run = (...args: ReadonlyArray<string>): HistoryStep => ({ args });
const write = (files: Record<string, string>): HistoryStep => ({ files });

// The feature's commits and main's part at notes.txt. Every commit has the same author and date, so
// only the changes themselves tell a landed copy from any other commit.
const divergedLanding = Effect.gen(function* () {
  const cwd = yield* makeTmpDir();
  yield* initRepoWithCommit(cwd);
  yield* git(cwd, ["branch", "-M", "main"]);
  const commit = (files: Record<string, string>) =>
    Effect.gen(function* () {
      for (const [name, contents] of Object.entries(files))
        yield* writeTextFile(cwd, name, contents);
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, [
        "commit",
        "--date=2026-01-01T00:00:00Z",
        "-m",
        Object.keys(files).join(" "),
      ]);
    });
  yield* commit({ "code.py": codeReturning("  return 1"), "notes.txt": "old\n" });
  yield* git(cwd, ["switch", "-c", "feature"]);
  yield* commit({ "code.py": codeReturning("    return 2") });
  yield* git(cwd, ["switch", "main"]);
  yield* commit({ "other.txt": "other\n" });
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return {
    cwd,
    commit,
    play: (steps: ReadonlyArray<HistoryStep>) =>
      Effect.forEach(steps, (step) => ("args" in step ? git(cwd, step.args) : commit(step.files)), {
        discard: true,
      }),
    land: git(cwd, ["cherry-pick", "feature"]),
    overlap: commit({ "code.py": codeReturning("    return 3") }),
    count: (acceptOverlappedLanding: boolean) =>
      git(cwd, ["switch", "feature"]).pipe(
        Effect.andThen(
          driver.countUnmergedCommits({ cwd, baseRef: "main", acceptOverlappedLanding }),
        ),
      ),
  };
});
const codeReturning = (line: string, header = "def f():") =>
  `# 1\n# 2\n# 3\n# 4\n${header}\n${line}\n# 5\n# 6\n# 7\n# 8\n`;

it.layer(layerTest)("Git repository status", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a timed-out git command that ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const markerPath = pathService.join(yield* makeTmpDir(), "outlived-timeout");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const trapped = yield* Deferred.make<void>();

        const command = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ignoresSigterm",
            cwd,
            args: [
              "-c",
              `alias.hang=!trap '' TERM; echo trapped; sleep 3; touch '${markerPath}'`,
              "hang",
            ],
            progress: {
              onStdoutLine: (line) =>
                line === "trapped" ? Deferred.succeed(trapped, undefined) : Effect.void,
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(trapped);
        // The driver's timeout ends a command the same way: by interrupting it.
        yield* Fiber.interrupt(command);

        assert.isFalse(
          yield* fileSystem.exists(markerPath),
          "the timed-out git command kept running until it finished on its own",
        );
      }),
  );

  it.effect("keeps large change sets available for status and commit preparation", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["config", "user.email", "test@test.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      // The selected paths, each listed twice, add up to more than Linux's default 2 MiB argument
      // limit. Git opens every file several times, so long paths keep the file count low; macOS
      // allows 1,024 characters in one.
      const argumentLimit = 2 * 1024 * 1024;
      const dir = Array.from({ length: 3 }, () => "d".repeat(200)).join("/");
      yield* fs.makeDirectory(path.join(cwd, dir), { recursive: true });
      const fileAt = (index: number) =>
        `${dir}/file-${String(index).padStart(5, "0")}-${"x".repeat(160)}.txt`;
      const files = Array.from(
        { length: Math.ceil(argumentLimit / 2 / fileAt(0).length) + 1 },
        (_, index) => fileAt(index),
      );
      yield* Effect.forEach(files, (file) => fs.writeFileString(path.join(cwd, file), "before\n"), {
        concurrency: 16,
        discard: true,
      });
      yield* git(cwd, ["add", "."]);
      const unborn = yield* driver.statusDetailsLocal(cwd);
      assert.lengthOf(unborn.workingTree.files, files.length);
      assert.equal(unborn.workingTree.insertions, files.length);
      const initial = yield* driver.commit(cwd, "initial", "");
      assert.match(initial.commitSha, /^[a-f0-9]{40}$/);
      assert.isFalse((yield* driver.statusDetailsLocal(cwd)).hasWorkingTreeChanges);
      yield* Effect.forEach(files, (file) => fs.writeFileString(path.join(cwd, file), "after\n"), {
        concurrency: 16,
        discard: true,
      });
      const status = yield* driver.statusDetailsLocal(cwd);
      assert.isTrue(status.hasWorkingTreeChanges);
      assert.lengthOf(status.workingTree.files, files.length);
      assert.equal(status.workingTree.insertions, files.length);
      assert.equal(status.workingTree.deletions, files.length);
      const context = yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false });
      assert.isNotNull(context);
      assert.isAbove(context!.stagedSummary.length, 1_000_000);
      assert.lengthOf(context!.stagedSummary.split("\n"), files.length);
      const selected = [...files.slice(1), ...files.slice(1)];
      assert.isAbove(selected.join("\0").length, argumentLimit);
      yield* driver.commit(cwd, "selected", "", { stage: { filePaths: selected } });
      assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "selected");
      assert.equal(yield* git(cwd, ["status", "--porcelain"]), `M ${files[0]}`);
    }),
  );

  it.effect("reads the current branch and upstream by name when other refs share them", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["checkout", "-b", "release"]);
      yield* git(cwd, ["push", "-u", "origin", "release"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "unpushed"]);
      yield* git(cwd, ["branch", "origin/release"]);
      yield* git(cwd, ["tag", "release"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
      assert.equal(remoteStatus.branch, "release");
      assert.equal(remoteStatus.upstreamRef, "origin/release");
      assert.equal(remoteStatus.aheadCount, 1);
      const preview = yield* driver.getReviewDiffPreview({ cwd });
      const branchRange = preview.sources.find((source) => source.kind === "branch-range");
      assert.equal(branchRange?.headRef, "release");
    }),
  );

  it.effect("reports a local upstream without a slash and its divergence", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
      yield* git(cwd, ["branch", "feature"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "advance base"]);
      yield* git(cwd, ["checkout", "feature"]);
      yield* git(cwd, ["branch", `--set-upstream-to=${initialBranch}`]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
      assert.equal(remoteStatus.upstreamRef, initialBranch);
      assert.equal(remoteStatus.hasUpstream, true);
      assert.equal(remoteStatus.aheadCount, 0);
      assert.equal(remoteStatus.behindCount, 1);
    }),
  );

  it.effect("counts unmerged work, and fails rather than reads 0 when a ref probe breaks", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      // A repository with no base to compare with may itself be on the default branch.
      assert.equal(yield* driver.countUnmergedCommits({ cwd }), 0);

      yield* git(cwd, ["checkout", "-b", "feature"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "feature.txt"]);
      yield* git(cwd, ["commit", "-m", "feature work"]);
      assert.equal(yield* driver.countUnmergedCommits({ cwd }), 1);

      // Git exits 128 for the missing loose `main` once packed-refs is unreadable; that is not absence.
      yield* git(cwd, ["pack-refs", "--all"]);
      yield* writeTextFile(pathService.join(cwd, ".git"), "packed-refs", "garbage line\n");
      const exit = yield* Effect.exit(driver.countUnmergedCommits({ cwd }));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("counts a commit as merged only when the base holds the same change", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      // A detached HEAD falls back to main, whatever init.defaultBranch says.
      const base = "main";
      yield* git(cwd, ["branch", "-M", base]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const commitFile = (name: string, contents: string) =>
        Effect.gen(function* () {
          yield* writeTextFile(cwd, name, contents);
          yield* git(cwd, ["add", name]);
          yield* git(cwd, ["commit", "-m", name]);
        });
      yield* commitFile("code.py", "def f():\n  return 1\n");

      yield* git(cwd, ["switch", "-c", "feature"]);
      yield* commitFile("picked.txt", "picked\n");
      // The base moves first, so the pick gets a SHA of its own.
      yield* git(cwd, ["switch", base]);
      yield* commitFile("other.txt", "other\n");
      yield* git(cwd, ["cherry-pick", "feature"]);
      yield* git(cwd, ["switch", "feature"]);
      assert.equal(yield* driver.countUnmergedCommits({ cwd, baseRef: base }), 0);

      // Patch-ids ignore whitespace, so they pair these two; in Python the indent is the change.
      yield* commitFile("code.py", "def f():\n    return 2\n");
      yield* git(cwd, ["switch", base]);
      yield* commitFile("code.py", "def f():\n  return 2\n");
      yield* git(cwd, ["switch", "feature"]);
      assert.equal(yield* driver.countUnmergedCommits({ cwd, baseRef: base }), 1);

      // A detached HEAD has no branch base, so its commits are compared with the default branch.
      yield* git(cwd, ["switch", "--detach"]);
      assert.equal(yield* driver.countUnmergedCommits({ cwd }), 1);

      // Without a default branch, nothing says which of a detached HEAD's commits are merged.
      yield* git(cwd, ["branch", "-m", base, "trunk"]);
      const error = yield* Effect.flip(driver.countUnmergedCommits({ cwd }));
      assert.equal(error.operation, "GitVcsDriver.countUnmergedCommits.base");
    }),
  );

  it.effect(
    "counts a landed commit main later overlaps only for a caller that needs it held now",
    () =>
      Effect.gen(function* () {
        const { land, overlap, count } = yield* divergedLanding;
        yield* land;
        yield* overlap;

        assert.equal(yield* count(true), 0);
        assert.equal(yield* count(false), 1);
      }),
  );

  it.effect("finds an overlapped landing whose surrounding lines main had already changed", () =>
    Effect.gen(function* () {
      const { cwd, commit, count } = yield* divergedLanding;
      yield* commit({ "code.py": codeReturning("  return 1").replace("# 3", "# three") });
      yield* git(cwd, ["cherry-pick", "feature"]);
      yield* commit({ "code.py": codeReturning("    return 3") });

      assert.equal(yield* count(true), 0);
    }),
  );

  it.effect("counts a commit main holds only reformatted", () =>
    Effect.gen(function* () {
      const { commit, overlap, count } = yield* divergedLanding;
      yield* commit({ "code.py": codeReturning("  return 2") });
      yield* overlap;

      assert.equal(yield* count(true), 1);
    }),
  );

  it.effect("counts an unlanded commit beside an overlapped landing", () =>
    Effect.gen(function* () {
      const { cwd, commit, land, overlap, count } = yield* divergedLanding;
      yield* land;
      yield* overlap;
      yield* git(cwd, ["switch", "feature"]);
      yield* commit({ "extra.txt": "extra\n" });

      assert.equal(yield* count(true), 1);
    }),
  );

  it.effect("counts a commit amended after it landed", () =>
    Effect.gen(function* () {
      const { cwd, land, overlap, count } = yield* divergedLanding;
      yield* land;
      yield* overlap;
      yield* git(cwd, ["switch", "feature"]);
      yield* writeTextFile(cwd, "code.py", codeReturning("    return 2  # why"));
      yield* git(cwd, ["commit", "-a", "--amend", "--no-edit"]);

      assert.equal(yield* count(true), 1);
    }),
  );

  // The default branch no longer has the work, so a chat that holds it is not finished.
  it.effect("counts a landed commit main later reverted", () =>
    Effect.gen(function* () {
      const { cwd, land, count } = yield* divergedLanding;
      yield* land;
      yield* git(cwd, ["revert", "--no-edit", "HEAD"]);

      assert.equal(yield* count(true), 1);
      assert.equal(yield* count(false), 1);
    }),
  );

  it.effect("counts a reverted landing beside an overlapped one", () =>
    Effect.gen(function* () {
      const { cwd, commit, overlap, count } = yield* divergedLanding;
      yield* git(cwd, ["switch", "feature"]);
      yield* commit({ "extra.txt": "extra\n" });
      yield* git(cwd, ["switch", "main"]);
      yield* git(cwd, ["cherry-pick", "main..feature"]);
      yield* git(cwd, ["revert", "--no-edit", "HEAD"]);
      yield* overlap;

      assert.isAbove(yield* count(true), 0);
    }),
  );

  const land = run("cherry-pick", "feature");
  const landAll = run("cherry-pick", "main..feature");
  const revert = run("revert", "--no-edit", "HEAD");
  const edit = write({ "code.py": codeReturning("    return 3") });
  const editMoved = write({ "moved.py": codeReturning("    return 3") });
  const rename = [run("mv", "code.py", "moved.py"), run("commit", "-m", "rename")];
  const addNote = [
    run("switch", "feature"),
    write({ "note.md": "note\n" }),
    run("switch", "main"),
    landAll,
  ];
  const landUndoneAnd = (redo: HistoryStep) => [
    run("switch", "feature"),
    revert,
    redo,
    run("switch", "main"),
    landAll,
  ];
  const sameTitle = [write({ "dep.txt": "new\n" }), run("commit", "--amend", "-m", "code.py")];
  const landOn = (branch: string) => [
    run("switch", "-c", branch),
    write({ [`${branch}.txt`]: "own\n" }),
    land,
    run("switch", "main"),
  ];
  const reapplyOn = (branch: string) => [
    land,
    revert,
    run("switch", "-c", branch),
    revert,
    run("switch", "main"),
    write({ "main.txt": "main\n" }),
  ];
  it.effect.each<[state: string, expected: number, main: ReadonlyArray<HistoryStep>]>([
    ["reverted", 1, [land, revert, edit]],
    ["reverted, then landed again", 0, [land, revert, land, edit]],
    // A message cannot prove that the work came back, and holding finished work is the safe mistake.
    ["reverted, then that revert reverted", 1, [land, revert, revert, edit]],
    [
      "reverted, then reapplied by a commit that restores nothing",
      1,
      [
        land,
        revert,
        revert,
        run("checkout", "HEAD~1", "--", "."),
        run("commit", "--amend", "--allow-empty", "--no-edit"),
        edit,
      ],
    ],
    [
      "reverted, then reapplied on a branch whose merge left that out",
      1,
      [...reapplyOn("side"), run("merge", "--no-ff", "-s", "ours", "side"), edit],
    ],
    [
      "reverted, then reapplied on a branch whose merge kept main's lines",
      1,
      [...reapplyOn("side"), edit, run("merge", "--no-ff", "-X", "ours", "side")],
    ],
    [
      "reverted, reapplied, reverted and landed again, then that reapply reverted",
      1,
      [land, revert, revert, revert, land, run("revert", "--no-edit", "HEAD~2"), edit],
    ],
    [
      "reverted after its file was renamed",
      1,
      [land, ...rename, run("revert", "--no-edit", "HEAD~1"), editMoved],
    ],
    [
      "reverted, then left out of the merge of a branch that also had it",
      1,
      [...landOn("stale"), land, revert, edit, run("merge", "--no-ff", "-s", "ours", "stale")],
    ],
    [
      "reverted with the merge that brought it",
      1,
      [
        ...landOn("side"),
        run("merge", "--no-ff", "side"),
        run("revert", "--no-edit", "-m", "1", "HEAD"),
        edit,
      ],
    ],
    [
      "brought by a merge, then the merge's own side reverted",
      0,
      [
        ...landOn("side"),
        write({ "main.txt": "main\n" }),
        run("merge", "--no-ff", "side"),
        run("revert", "--no-edit", "-m", "2", "HEAD"),
        edit,
      ],
    ],
    // The title is all that is left to go by: main never got the commit the message names.
    [
      "reverted on another branch, from which both were picked",
      1,
      [
        run("switch", "-c", "next"),
        write({ "next.txt": "next\n" }),
        land,
        revert,
        run("switch", "main"),
        run("cherry-pick", "next~1", "next"),
        edit,
      ],
    ],
    [
      "reverted by a squashed pull request",
      1,
      [land, run("rm", "code.py"), run("commit", "-m", 'Revert "code.py" (#12)')],
    ],
    [
      "reverted by a squashed pull request with another way to write it",
      1,
      [land, run("rm", "code.py"), run("commit", "-m", 'revert: "code.py" (#12) (#13)')],
    ],
    [
      "reverted by its pull request's title, which main gave a number",
      1,
      [
        land,
        run("commit", "--amend", "-m", "Return two (#12)"),
        run("rm", "code.py"),
        run("commit", "-m", 'Revert "Return two" (#13)'),
      ],
    ],
    [
      "left alone by a commit that only speaks of reverting its file",
      0,
      [land, edit, run("commit", "--allow-empty", "-m", "Stop reverting code.py on save")],
    ],
    // Main never says which "code.py" went, and holding finished work is the safe mistake.
    [
      "kept, while an older commit of the same title is reverted",
      1,
      [
        ...sameTitle,
        run("switch", "-C", "feature"),
        write({ "code.py": codeReturning("    return 2") }),
        run("switch", "main"),
        write({ "more.txt": "more\n" }),
        land,
        run("revert", "--no-edit", "HEAD~2"),
        edit,
      ],
    ],
    [
      "named as a revert itself, and reapplied by title",
      1,
      [
        run("switch", "feature"),
        run("commit", "--amend", "-m", 'Revert "old work"'),
        run("switch", "main"),
        land,
        edit,
        run("commit", "--allow-empty", "-m", 'Reapply "old work"'),
      ],
    ],
    [
      "reverted by the branch's own commit id",
      1,
      [land, run("revert", "--no-edit", "feature"), edit],
    ],
    [
      "reverted with main's side of a later merge",
      1,
      [
        ...landOn("side").filter((step) => step !== land),
        land,
        run("merge", "--no-ff", "side"),
        run("revert", "--no-edit", "--reference", "-m", "2", "HEAD"),
        edit,
      ],
    ],
    // Its exact copy stays in main's history, so nothing is lost: what follows is main's own work.
    ["taken back by hand", 0, [land, write({ "code.py": codeReturning("  return 1") }), edit]],
    [
      "taken back by hand and left alone",
      0,
      [land, write({ "code.py": codeReturning("  return 1") })],
    ],
    [
      "left with an added file deleted",
      0,
      [...addNote, run("rm", "note.md"), run("commit", "-m", "rm")],
    ],
    [
      "left with an added file renamed",
      0,
      [...addNote, run("mv", "note.md", "moved.md"), run("commit", "-m", "mv")],
    ],
    [
      "left with an added file folded into another",
      0,
      [...addNote, run("rm", "note.md"), write({ "notes.txt": "old\nnote\n" })],
    ],
    // Main can apply the branch's own revert again, so that one counts as well.
    ["landed with the branch's own revert and reapply of it", 1, [...landUndoneAnd(revert), edit]],
    [
      "landed with the branch's own revert and reapply of it, then that revert again",
      1,
      [...landUndoneAnd(revert), run("cherry-pick", "feature~1"), edit],
    ],
    [
      "landed with the branch's own revert of it and more work, then that revert again",
      1,
      [
        ...landUndoneAnd(
          write({ "code.py": codeReturning("    return 2"), "test.py": "assert True\n" }),
        ),
        run("cherry-pick", "feature~1"),
        edit,
      ],
    ],
    [
      "landed with a revert the branch took from another branch, which main then merged",
      1,
      [
        land,
        run("switch", "-c", "undo"),
        revert,
        run("switch", "feature"),
        run("cherry-pick", "undo"),
        revert,
        run("switch", "main"),
        write({ "main.txt": "main\n" }),
        run("cherry-pick", "feature~1", "feature"),
        run("merge", "--no-ff", "undo"),
        edit,
      ],
    ],
    ["left with its file deleted", 0, [land, run("rm", "code.py"), run("commit", "-m", "delete")]],
    ["landed on a branch main merged", 0, [...landOn("side"), run("merge", "side"), edit]],
    [
      "left out of the merge that brought it",
      0,
      [...landOn("side"), run("merge", "--no-ff", "-s", "ours", "side"), edit],
    ],
    ["landed onto a renamed file", 0, [...rename, land, editMoved]],
  ])("counts a landed commit by what main's history says of it: %s", ([, expected, main]) =>
    Effect.gen(function* () {
      const { play, count } = yield* divergedLanding;
      yield* play(main);

      assert.equal(yield* count(true), expected);
    }),
  );

  it.effect.each<[named: string, main: ReadonlyArray<HistoryStep>, message: string]>([
    ["short id", [land], "Take it out\n\nThis reverts commit <HEAD>."],
    ["short id on the branch", [land], "Take it out\n\nThis reverts commit <feature>."],
    [
      "title, beside the ids of other commits",
      [land],
      `Revert "code.py" (#12)\n\nThis reverts commit <HEAD~1>.\n\nThis reverts commit ${"f".repeat(40)}.`,
    ],
    [
      "merge, with no word on which side was kept",
      [...landOn("side").filter((step) => step !== land), land, run("merge", "--no-ff", "side")],
      "Take it out\n\nThis reverts commit <HEAD>.",
    ],
    [
      "revert, which a later message only quotes",
      [land, revert],
      "Explain reverts\n\nGit writes:\n\nThis reverts commit <HEAD>.",
    ],
    [
      "revert, in a squashed pull request that reapplied it and backed out",
      [land, revert],
      `Add a file (#14)\n\n* Reapply "code.py"\n\nThis reverts commit <HEAD>.\n\n* Revert "Reapply "code.py""\n\nThis reverts commit ${"f".repeat(40)}.`,
    ],
  ])("counts a landed commit main's history calls reverted by its %s", ([, main, message]) =>
    Effect.gen(function* () {
      const { cwd, play, count } = yield* divergedLanding;
      yield* play(main);
      const [quoted, ref] = /<(.+)>/.exec(message)!;
      const id = (yield* git(cwd, ["rev-parse", "--short", ref!])).trim();
      yield* play([run("rm", "code.py"), run("commit", "-m", message.replace(quoted, id)), edit]);

      assert.equal(yield* count(true), 1);
    }),
  );

  it.effect("accepts a landing with one commit reverted and landed again", () =>
    Effect.gen(function* () {
      const { play, count } = yield* divergedLanding;
      yield* play([
        run("switch", "feature"),
        write({ "extra.txt": "extra\n" }),
        run("switch", "main"),
        landAll,
        revert,
        land,
        edit,
      ]);

      assert.equal(yield* count(true), 0);
    }),
  );

  it.effect("counts a branch whose merge commit drops work main still has", () =>
    Effect.gen(function* () {
      const { play, count } = yield* divergedLanding;
      yield* play([
        run("switch", "-c", "side", "feature~1"),
        write({ "extra.txt": "extra\n" }),
        run("switch", "main"),
        land,
        run("cherry-pick", "side"),
        write({ "resolved.txt": "resolved\n" }),
        edit,
        run("switch", "feature"),
        run("merge", "--no-ff", "--no-commit", "side"),
        run("rm", "-f", "extra.txt"),
        write({ "resolved.txt": "resolved\n" }),
      ]);

      assert.isAbove(yield* count(true), 0);
    }),
  );

  it.effect("counts a landing that takes too many merges to prove", () =>
    Effect.gen(function* () {
      const { play, count } = yield* divergedLanding;
      // Each commit could be a copy of any other, which makes 33 x 33 pairs.
      yield* play([
        run("switch", "feature"),
        ...Array.from({ length: 32 }, (_, index) => write({ [`${index}.txt`]: "extra\n" })),
        run("switch", "main"),
        landAll,
        edit,
      ]);

      assert.isAbove(yield* count(true), 0);
    }),
  );

  it.effect("never reads a landing as merged when Git cannot check a possible copy", () =>
    Effect.gen(function* () {
      const { cwd, play, count } = yield* divergedLanding;
      yield* play([land, edit]);
      const blob = (yield* git(cwd, ["rev-parse", "HEAD:code.py"])).trim();
      yield* play([write({ "code.py": codeReturning("    return 4") })]);
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.remove(`${cwd}/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`);

      const unmerged = yield* Effect.exit(count(true));
      assert.isFalse(Exit.isSuccess(unmerged) && unmerged.value === 0);
    }),
  );

  it.effect("accepts a landing main later reworked in part, one place at a time", () =>
    Effect.gen(function* () {
      const { cwd, commit, count } = yield* divergedLanding;
      const lines = (first: string, last: string) => `${first}\n1\n2\n3\n4\n5\n6\n${last}\n`;
      yield* commit({ "two.txt": lines("a", "z") });
      yield* git(cwd, ["switch", "-C", "feature"]);
      yield* commit({ "two.txt": lines("A", "Z") });
      yield* git(cwd, ["switch", "main"]);
      yield* commit({ "other.txt": "more\n" });
      yield* git(cwd, ["cherry-pick", "feature"]);
      yield* commit({ "two.txt": lines("A", "z") });
      yield* commit({ "two.txt": lines("edited", "z") });

      assert.equal(yield* count(true), 0);
    }),
  );

  it.effect("counts a redone commit main took only before its revert", () =>
    Effect.gen(function* () {
      const { cwd, overlap, count } = yield* divergedLanding;
      yield* git(cwd, ["switch", "feature"]);
      yield* git(cwd, ["revert", "--no-edit", "HEAD"]);
      yield* git(cwd, ["cherry-pick", "HEAD~1"]);
      yield* git(cwd, ["switch", "main"]);
      yield* git(cwd, ["cherry-pick", "main..feature~1"]);
      yield* overlap;

      assert.isAbove(yield* count(true), 0);
    }),
  );

  it.effect("accepts a landing whose later commit removes what an earlier one added", () =>
    Effect.gen(function* () {
      const { cwd, commit, overlap, count } = yield* divergedLanding;
      yield* git(cwd, ["switch", "feature"]);
      yield* commit({ "notes.txt": "old\ndraft\n" });
      yield* commit({ "notes.txt": "old\n" });
      yield* git(cwd, ["switch", "main"]);
      yield* git(cwd, ["cherry-pick", "main..feature"]);
      yield* overlap;

      assert.equal(yield* count(true), 0);
    }),
  );

  it.effect("accepts an overlapped landing that a merge driver would merge cleanly", () =>
    Effect.gen(function* () {
      const { cwd, land, overlap, count } = yield* divergedLanding;
      yield* writeTextFile(cwd, ".git/info/attributes", "code.py merge=union\n");
      yield* land;
      yield* overlap;

      assert.equal(yield* count(true), 0);
    }),
  );

  // A merge that reads one of these settings keeps main's side and says it merged, or crashes.
  const driver = '[merge "notes"]\n\tdriver = true\n';
  const renormalize = "[merge]\n\trenormalize = true\n";
  type Settings = {
    readonly attributes?: string;
    readonly config?: string;
    readonly env?: (config: string) => NodeJS.ProcessEnv;
    readonly notes: string;
  };
  it.effect.each<[source: string, settings: Settings]>([
    ["a merge driver", { attributes: "* merge=notes\n", config: driver, notes: "feature\nold\n" }],
    [
      "a default merge driver",
      { config: `${driver}[merge]\n\tdefault = notes\n`, notes: "feature\nold\n" },
    ],
    ["the user's attributes", { attributes: "* merge=union\n", notes: "" }],
    ["the user's settings", { attributes: "* text\n", config: renormalize, notes: "old\r\n" }],
    [
      "the system's settings",
      {
        attributes: "* text\n",
        config: renormalize,
        env: (config) => ({ GIT_CONFIG_SYSTEM: config }),
        notes: "old\r\n",
      },
    ],
    [
      "settings in the environment",
      {
        attributes: "* text\n",
        env: () => ({
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "merge.renormalize",
          GIT_CONFIG_VALUE_0: "true",
        }),
        notes: "old\r\n",
      },
    ],
    [
      "settings an outer git command passed on",
      {
        attributes: "* text\n",
        env: () => ({ GIT_CONFIG_PARAMETERS: "'merge.renormalize=true'" }),
        notes: "old\r\n",
      },
    ],
  ])("counts a commit whose landing left out what %s dropped", ([, settings]) =>
    Effect.gen(function* () {
      const { attributes = "", config = "", notes } = settings;
      const { cwd, commit, count } = yield* divergedLanding;
      yield* git(cwd, ["switch", "feature"]);
      yield* writeTextFile(cwd, "notes.txt", notes);
      yield* git(cwd, ["commit", "-a", "--amend", "--no-edit"]);
      yield* git(cwd, ["switch", "main"]);
      yield* commit({ "notes.txt": "main\nold\n" });
      yield* commit({ "code.py": codeReturning("    return 2") });
      // No driver settles a deleted file, so the tips conflict and the landing check decides.
      yield* git(cwd, ["rm", "code.py"]);
      yield* git(cwd, ["commit", "-m", "delete"]);
      const home = yield* makeTmpDir();
      const configFile = NodePath.join(home, "config");
      yield* writeTextFile(home, "config", config);
      yield* writeTextFile(home, "git/attributes", attributes);

      const unmerged = yield* count(true).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...(yield* HostProcess.Environment),
          XDG_CONFIG_HOME: home,
          ...(settings.env?.(configFile) ?? { GIT_CONFIG_GLOBAL: configFile }),
        }),
      );
      assert.equal(unmerged, 1);
    }),
  );

  it.effect(
    "counts a rebased commit as merged when the repository's merge driver settles its conflict",
    (ctx) =>
      Effect.gen(function* () {
        if (!gitHasAttrSource)
          return ctx.skip("Needs Git 2.40 or later to read attributes from HEAD.");
        const cwd = yield* makeTmpDir();
        // Keeps main's side, as a release-notes driver keeps the notes main already has.
        yield* commitDivergedNotes(cwd, "true");
        // main ships the feature by rebase, its notes holding both sides' lines.
        yield* git(cwd, ["switch", "main"]);
        yield* writeTextFile(cwd, "notes.md", "main\nfeature\nold\n");
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "feature, rebased"]);
        yield* git(cwd, ["switch", "feature"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.equal(yield* driver.countUnmergedCommits({ cwd, baseRef: "main" }), 0);
      }),
  );

  it.effect.each(["interrupt", "timeout"] as const)(
    "a merge probe stopped by $0 while a merge driver runs leaves the driver's files out of the checkout",
    (stop, ctx) =>
      Effect.gen(function* () {
        if (!gitHasAttrSource)
          return ctx.skip("Needs Git 2.40 or later to read attributes from HEAD.");
        const cwd = yield* makeTmpDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const driverCwd = yield* Deferred.make<string>();
        const sockets = new Set<NodeNet.Socket>();
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeNet.createServer((socket) => {
              sockets.add(socket);
              socket.on("error", ignoreKilledDriverReset);
              let received = "";
              socket.setEncoding("utf8");
              socket.on("data", (chunk: string) => {
                received += chunk;
                if (received.endsWith("\n"))
                  Deferred.doneUnsafe(driverCwd, Exit.succeed(received.trimEnd()));
              });
            }),
          ),
          (server) =>
            Effect.sync(() => {
              for (const socket of sockets) socket.destroy();
              server.close();
            }),
        );
        yield* Effect.callback<void, Error>((resume) => {
          server.once("error", (error) => resume(Effect.fail(error)));
          server.listen(0, "127.0.0.1", () => resume(Effect.void));
        });
        const address = server.address();
        if (address === null || typeof address === "string") return assert.fail("no TCP port");
        // Reports where Git runs it, then holds the merge open until the test ends; Git has
        // written its inputs by then.
        const mergeDriver = pathService.join(yield* makeTmpDir(), "held-merge.cjs");
        yield* fileSystem.writeFileString(
          mergeDriver,
          `const s = require('node:net').connect(${address.port}, '127.0.0.1', () => s.write(process.cwd() + '\\n')); s.resume(); s.on('error', () => process.exit(1)); s.on('close', () => process.exit(1));`,
        );
        yield* commitDivergedNotes(cwd, `"${process.execPath}" "${mergeDriver}" %O %A %B`);
        // The server's spawner: on Windows only it ends a killed Git's merge driver, which otherwise
        // keeps the scratch directory as its cwd and so in use.
        const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerChildProcessSpawner));

        const probe = yield* driver
          .countUnmergedCommits({ cwd, baseRef: "main" })
          .pipe(Effect.result, Effect.forkChild);
        const scratch = yield* Deferred.await(driverCwd).pipe(
          Effect.raceFirst(
            Fiber.join(probe).pipe(
              Effect.andThen(Effect.die("the probe ended before its merge driver started")),
            ),
          ),
        );
        if (stop === "interrupt") yield* Fiber.interrupt(probe);
        else yield* TestClock.adjust("30 seconds");
        const result = yield* Fiber.await(probe);

        if (stop === "interrupt")
          assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
        else
          assert.deepInclude(
            Exit.isSuccess(result) && Result.isFailure(result.value) ? result.value.failure : {},
            { reason: "timed_out", cwd },
          );
        assert.deepEqual(
          (yield* fileSystem.readDirectory(cwd)).filter((entry) =>
            entry.startsWith(".merge_file_"),
          ),
          [],
        );
        assert.isFalse(yield* fileSystem.exists(scratch), "the scratch directory is removed");
      }),
  );

  it.effect("does not open a project folder laid out as a bare repository", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      // Plain files a project save or a clone can hold. Git discovers them as a bare repository.
      const planted = pathService.join(cwd, "planted");
      yield* writeTextFile(planted, "HEAD", "ref: refs/heads/main\n");
      yield* writeTextFile(planted, "objects/info/keep", "");
      yield* writeTextFile(planted, "refs/heads/keep", "");
      yield* writeTextFile(
        planted,
        "config",
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
      );

      yield* Effect.exit(driver.statusDetailsLocal(planted));
      assert.isFalse(yield* fileSystem.exists(pathService.join(planted, "fsmonitor-runs")));
      assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isRepo);
    }),
  );

  it.effect("reads Changes totals without minimizing and keeps review diffs minimal", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["config", "diff.algorithm", "myers"]);
      // Repeated lines make the default and minimal algorithms choose different edits.
      const lines = Array.from({ length: 2000 }, (_, index) => index);
      yield* writeTextFile(
        cwd,
        "repeated.txt",
        lines.map((index) => `${(index ^ (index >> 3)) % 16}\n`).join(""),
      );
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "repeated lines"]);
      yield* git(cwd, ["checkout", "-b", "feature/totals"]);
      yield* writeTextFile(
        cwd,
        "repeated.txt",
        lines.map((index) => `${(index ^ (index >> 5)) % 16}\n`).join(""),
      );
      const defaultStat = yield* git(cwd, ["diff", "--numstat", "HEAD", "--"]);
      const minimalStat = yield* git(cwd, ["diff", "--minimal", "--numstat", "HEAD", "--"]);
      assert.notEqual(defaultStat, minimalStat);
      const [insertions, deletions] = defaultStat.split("\t");
      const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
      assert.deepInclude(status.branchChanges, {
        baseRef: initialBranch,
        insertions: Number(insertions),
        deletions: Number(deletions),
      });

      const [additions, removals] = minimalStat.split("\t");
      const minimalPatch = yield* git(cwd, [
        "diff",
        "--minimal",
        "--patch",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "HEAD",
        "--",
      ]);
      const preview = yield* driver.getReviewDiffPreview({ cwd });
      for (const source of preview.sources) {
        assert.deepStrictEqual(source.files, [
          {
            path: "repeated.txt",
            previousPath: null,
            changeType: "change",
            additions: Number(additions),
            deletions: Number(removals),
          },
        ]);
        assert.strictEqual(source.diff.trim(), minimalPatch);
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "lists the real repository through a symlink when a decoy repo occupies the lexical common dir",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const sandbox = yield* makeTmpDir("git-symlink-subdir-");
        yield* initRepoWithCommit(sandbox);
        yield* git(sandbox, ["branch", "-M", "decoy-only"]);
        const repo = pathService.join(sandbox, "repo");
        const link = pathService.join(sandbox, "nest", "link");
        yield* fileSystem.makeDirectory(pathService.join(repo, "sub", "dir"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(pathService.dirname(link), { recursive: true });
        yield* fileSystem.symlink(pathService.join(repo, "sub", "dir"), link);

        yield* initRepoWithCommit(repo);
        // Worktrees are refused from a folder the repository does not track.
        yield* writeTextFile(pathService.join(repo, "sub", "dir"), "package.json", "{}\n");
        yield* git(repo, ["add", "sub"]);
        yield* git(repo, ["commit", "-m", "track the package folder"]);
        yield* git(repo, ["checkout", "-b", "real-only"]);

        // The decoy must exist before the first lookup, which caches repository paths.
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const refs = yield* driver.listRefs({ cwd: link });
        assert.isTrue(refs.isRepo);
        assert.isFalse(refs.refs.some((ref) => ref.name === "decoy-only"));
        assert.isTrue(refs.refs.some((ref) => ref.name === "real-only"));

        yield* driver.createWorktree({
          cwd: link,
          path: pathService.join(yield* makeTmpDir("git-worktrees-"), "real"),
          refName: "real-only",
          newRefName: "feature/real-created",
        });
        const createdRefs = yield* driver.listRefs({ cwd: link });
        assert.isFalse(createdRefs.isAtRepositoryRoot);
        assert.isFalse(createdRefs.refs.some((ref) => ref.name === "decoy-only"));
        assert.isTrue(createdRefs.refs.some((ref) => ref.name === "real-only" && ref.current));
        assert.isTrue(createdRefs.refs.some((ref) => ref.name === "feature/real-created"));
      }),
  );

  it.effect("reads Changes totals without rewriting the real index for stat-dirty files", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeTextFile(cwd, "tracked.txt", "same content\n");
      yield* git(cwd, ["add", "tracked.txt"]);
      yield* git(cwd, ["commit", "-m", "add tracked file"]);
      yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
      const indexPath = path.join(cwd, ".git", "index");
      const originalIndex = yield* fileSystem.readFile(indexPath);

      const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      assert.strictEqual(status.branchChanges?.insertions, 0);
      assert.strictEqual(status.branchChanges?.deletions, 0);
      // Writing the index takes index.lock, which makes concurrent user Git writes fail.
      assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), originalIndex);
    }),
  );

  // `diff-index --numstat` prints `-  -  path` for a binary file whose stat data changed, though
  // its content did not; pnpm adding or removing a hard link to a tracked file does this.
  it.effect("lists no file for stat-dirty binary and -diff files whose content is unchanged", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeTextFile(cwd, ".gitattributes", "*.lock -diff\n");
      yield* writeTextFile(cwd, "image.bin", "\0\u0001binary");
      yield* writeTextFile(cwd, "data.lock", "pinned\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add binary files"]);
      yield* git(cwd, ["checkout", "-b", "feature/stat-dirty"]);
      yield* writeTextFile(cwd, "feature.ts", "export const one = 1;\nexport const two = 2;\n");
      yield* git(cwd, ["add", "feature.ts"]);
      yield* git(cwd, ["commit", "-m", "feature work"]);
      // A fixed old time differs from the one the index recorded, whatever the clock reads.
      for (const name of ["image.bin", "data.lock"]) {
        yield* fileSystem.utimes(path.join(cwd, name), 1_000_000_000, 1_000_000_000);
      }
      const indexPath = path.join(cwd, ".git", "index");
      const originalIndex = yield* fileSystem.readFile(indexPath);

      const status = yield* driver.statusDetailsLocal(cwd, {
        listAllChanges: true,
        includeBranchChanges: true,
      });

      assert.deepStrictEqual(status.workingTree.files, []);
      assert.isFalse(status.hasWorkingTreeChanges);
      assert.deepInclude(status.branchChanges, {
        baseRef: initialBranch,
        insertions: 2,
        deletions: 0,
      });
      assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), originalIndex);
    }),
  );

  it.effect("lists a changed binary file and not the stat-dirty one beside it", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* writeTextFile(cwd, "image.bin", "\0\u0001binary");
      yield* writeTextFile(cwd, "untouched.bin", "\0\u0002binary");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add binary files"]);
      yield* writeTextFile(cwd, "image.bin", "\0\u0001changed");
      yield* fileSystem.utimes(path.join(cwd, "untouched.bin"), 1_000_000_000, 1_000_000_000);

      const status = yield* driver.statusDetailsLocal(cwd, { listAllChanges: true });

      assert.deepStrictEqual(status.workingTree.files, [
        { path: "image.bin", insertions: 0, deletions: 0 },
      ]);
      assert.isTrue(status.hasWorkingTreeChanges);
    }),
  );

  // Past the pathspec bound diff-index reads every path, so only status's list keeps stat-dirty
  // files out.
  it.effect("lists no stat-dirty file when more files changed than pathspecs carry", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const names = Array.from({ length: 129 }, (_, index) => `file-${index}.txt`);
      for (const name of names) yield* writeTextFile(cwd, name, "before\n");
      yield* writeTextFile(cwd, "image.bin", "\0\u0001binary");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add files"]);
      for (const name of names) yield* writeTextFile(cwd, name, "after\n");
      yield* fileSystem.utimes(path.join(cwd, "image.bin"), 1_000_000_000, 1_000_000_000);

      const status = yield* driver.statusDetailsLocal(cwd, { listAllChanges: true });

      assert.deepStrictEqual(
        status.workingTree.files,
        names
          .map((name) => ({ path: name, insertions: 1, deletions: 1 }))
          .sort((a, b) => a.path.localeCompare(b.path)),
      );
    }),
  );

  it.effect("Changes compares the default branch with its tracking upstream, not origin", () =>
    Effect.gen(function* () {
      // `origin` is a fork whose main is behind; the checkout tracks the
      // canonical repository through a second remote.
      const canonical = yield* makeTmpDir();
      yield* initRepoWithCommit(canonical);
      yield* git(canonical, ["branch", "-M", "main"]);
      const fork = yield* makeTmpDir();
      yield* git(fork, ["clone", "--quiet", canonical, "."]);
      yield* writeTextFile(canonical, "canonical.txt", "one\ntwo\nthree\n");
      yield* git(canonical, ["add", "canonical.txt"]);
      yield* git(canonical, ["commit", "-m", "canonical moves ahead"]);

      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["init", "-b", "main"]);
      yield* git(cwd, ["remote", "add", "origin", fork]);
      yield* git(cwd, ["remote", "add", "upstream", canonical]);
      yield* git(cwd, ["fetch", "--quiet", "--all"]);
      yield* git(cwd, ["reset", "--hard", "--quiet", "upstream/main"]);
      yield* git(cwd, ["branch", "--set-upstream-to=upstream/main", "main"]);

      const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
      assert.deepInclude(status.branchChanges, {
        baseRef: "upstream/main",
        insertions: 0,
        deletions: 0,
      });
      const preview = yield* driver.getReviewDiffPreview({ cwd });
      const changes = preview.sources.find((source) => source.kind === "branch-range")!;
      assert.strictEqual(changes.baseRef, "upstream/main");
      assert.deepStrictEqual(changes.files, []);

      // Without an upstream the primary remote's copy stays the base.
      yield* git(cwd, ["branch", "--unset-upstream", "main"]);
      const untracked = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
      assert.deepInclude(untracked.branchChanges, {
        baseRef: "origin/main",
        insertions: 3,
        deletions: 0,
      });
    }),
  );

  it.effect("counts many untracked files exactly while collapsing their directory in status", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const untrackedScanRoots: string[][] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("ls-files") &&
          command.args.includes("--others")
        ) {
          untrackedScanRoots.push(command.args.slice(command.args.indexOf("--") + 1).map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* git(cwd, ["branch", "-M", "main"]);
      yield* git(cwd, ["checkout", "-b", "feature/many-untracked"]);
      yield* writeTextFile(cwd, ".git/info/exclude", "ignored.txt\n");
      yield* writeTextFile(cwd, "bulk[1]/ignored.txt", "ignored\n");
      const clean = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
      assert.deepInclude(clean.branchChanges, {
        baseRef: "main",
        insertions: 0,
        deletions: 0,
      });
      assert.deepStrictEqual(untrackedScanRoots, []);
      yield* Effect.forEach(
        Array.from({ length: 1_001 }, (_, index) => `bulk[1]/${index}.txt`),
        (file) => writeTextFile(cwd, file, "one\ntwo\n"),
        { concurrency: 32, discard: true },
      );

      for (const scenario of ["normal", "all", "no", "long names"]) {
        if (scenario === "long names") {
          yield* Effect.forEach(
            Array.from({ length: 50 }, (_, index) => `${"a".repeat(180)}-${index}.txt`),
            (file) => writeTextFile(cwd, file, "long name\n"),
            { concurrency: 32, discard: true },
          );
        }
        const mode = scenario === "long names" ? "normal" : scenario;
        yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
        untrackedScanRoots.length = 0;
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepInclude(status.branchChanges, {
          baseRef: "main",
          insertions: scenario === "long names" ? 2_052 : 2_002,
          deletions: 0,
        });
        assert.deepStrictEqual(untrackedScanRoots, [
          scenario === "normal" || scenario === "no" ? [":(top,literal)bulk[1]/"] : [],
        ]);
        if (scenario === "normal" || scenario === "no") {
          assert.deepStrictEqual(
            status.workingTree.files.map((file) => file.path),
            ["bulk[1]/"],
          );
        } else if (scenario === "all") {
          assert.lengthOf(status.workingTree.files, 1_001);
        }
      }
    }),
  );

  it.effect("reports a new repository without waiting on a huge untracked file's line count", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* git(cwd, ["init", "-b", "main"]);
      yield* writeTextFile(cwd, "small.txt", "line\n");
      yield* writeTextFile(cwd, "large.data", "");
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 8 * 1024 * 1024 * 1024);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const totalsDiffSettled = yield* Deferred.make<void>();
      const largeFileDiffAbandonedAt = yield* Deferred.make<number>();
      // Stands in for `git diff --numstat` reading gigabytes of untracked file content.
      const readsLargeFile = (command: ChildProcess.Command) => {
        const indexFile =
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("--numstat") &&
          command.options.env?.GIT_INDEX_FILE;
        return (
          typeof indexFile === "string" &&
          NodeFS.readFileSync(indexFile).includes(Buffer.from("large.data"))
        );
      };
      const spawner = ChildProcessSpawner.make((command) =>
        readsLargeFile(command)
          ? Deferred.succeed(totalsDiffSettled, undefined).pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  ...makeSuccessfulHandle(""),
                  isRunning: Effect.succeed(true),
                  exitCode: Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Clock.currentTimeMillis.pipe(
                        Effect.flatMap((now) => Deferred.succeed(largeFileDiffAbandonedAt, now)),
                      ),
                    ),
                  ),
                }),
              ),
            )
          : delegate.spawn(command),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const startedAt = yield* Clock.currentTimeMillis;

      const status = yield* driver
        .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges: true })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(totalsDiffSettled), Fiber.await(status));
      // Git's default command timeout, which is what releases the status on main.
      yield* TestClock.adjust("30 seconds");
      const reported = yield* Fiber.join(status);

      const statusHeldForMs = (yield* Deferred.isDone(largeFileDiffAbandonedAt))
        ? (yield* Deferred.await(largeFileDiffAbandonedAt)) - startedAt
        : 0;
      assert.isAtMost(statusHeldForMs, 5_000, "status waited on the untracked line count");
      assert.isTrue(reported.isRepo);
      assert.strictEqual(reported.branch, "main");
    }).pipe(Effect.provide(layerServerConfig)),
  );

  it.effect("counts totals when a large unstaged copy of a removed file stays on disk", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      yield* writeTextFile(cwd, "asset.data", "old\n");
      yield* git(cwd, ["add", "asset.data"]);
      yield* git(cwd, ["commit", "-m", "add asset"]);
      yield* git(cwd, ["rm", "--cached", "asset.data"]);
      yield* fileSystem.truncate(pathService.join(cwd, "asset.data"), 257 * 1024 * 1024);
      yield* writeTextFile(cwd, "ordinary.txt", "new\n");

      const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      assert.deepInclude(status.branchChanges, {
        baseRef: null,
        insertions: 1,
        deletions: 1,
      });
      const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });
      assert.deepStrictEqual(
        preview.sources.find((source) => source.kind === "working-tree")?.files,
        [
          {
            path: "asset.data",
            previousPath: null,
            changeType: "deleted",
            additions: 0,
            deletions: 1,
          },
          {
            path: "ordinary.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ],
      );
    }),
  );

  it.effect("keeps an oversized untracked file out of the review diff", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      yield* writeTextFile(cwd, "README.md", "# tracked change\n");
      yield* writeTextFile(cwd, "ordinary.txt", "new\n");
      yield* writeTextFile(cwd, "large.data", "");
      // Sparse: the logical size is over the budget without allocating it.
      yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 257 * 1024 * 1024);

      const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });

      const source = preview.sources.find((source) => source.kind === "working-tree")!;
      assert.isUndefined(source.files);
      assert.isUndefined(source.patchesDeferred);
      assert.isTrue(source.truncated);
      assert.include(source.diff, "+# tracked change");
      assert.include(source.diff, "b/ordinary.txt");
      assert.notInclude(source.diff, "large.data");
    }),
  );

  it.effect("reports changes to a file named HEAD", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "HEAD", "first line\n");
      yield* git(cwd, ["add", "HEAD"]);
      yield* git(cwd, ["commit", "-m", "add HEAD file"]);
      yield* writeTextFile(cwd, "HEAD", "first line\nsecond line\n");

      const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

      assert.equal(status.isRepo, true);
      assert.equal(status.hasWorkingTreeChanges, true);
      assert.deepInclude(status.workingTree.files, {
        path: "HEAD",
        insertions: 1,
        deletions: 0,
      });
    }),
  );

  it.effect("reports renamed and non-ASCII files by paths that can be committed", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "src/old.ts", "one\ntwo\nthree\n");
      yield* writeTextFile(cwd, "café notes.md", "draft\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add files"]);
      yield* git(cwd, ["mv", "src/old.ts", "src/new.ts"]);
      yield* writeTextFile(cwd, "src/new.ts", "one\ntwo\nthree\nfour\n");
      yield* writeTextFile(cwd, "café notes.md", "draft\nedit\n");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const status = yield* driver.statusDetails(cwd);

      assert.deepEqual(status.workingTree.files, [
        { path: "café notes.md", insertions: 1, deletions: 0 },
        { path: "src/new.ts", insertions: 1, deletions: 0 },
        { path: "src/old.ts", insertions: 0, deletions: 0 },
      ]);
      yield* driver.commit(cwd, "Commit selection", "", {
        stage: { filePaths: status.workingTree.files.map((file) => file.path) },
      });
      assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
    }),
  );

  it.effect("commits selected files from a nested project directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      // A root basename ending in whitespace catches a root lookup that trims Git's output.
      const cwd = path.join(yield* makeTmpDir(), isWindowsHost ? "nested repo" : "repo ");
      yield* (yield* FileSystem.FileSystem).makeDirectory(cwd);
      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add nested file"]);
      yield* writeTextFile(cwd, "nested/tracked.txt", "one\ntwo\n");
      yield* writeTextFile(cwd, "nested/new.txt", "new\n");
      yield* writeTextFile(cwd, "README.md", "# test\nleft out\n");
      const nestedCwd = path.join(cwd, "nested");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const status = yield* driver.statusDetails(nestedCwd);

      assert.deepEqual(status.workingTree.files, [
        { path: "nested/new.txt", insertions: 0, deletions: 0 },
        { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
        { path: "README.md", insertions: 1, deletions: 0 },
      ]);
      // The root is what the paths above are relative to, not the nested cwd, and it keeps
      // the trailing space so the resolved editor target is the file that exists.
      assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(cwd));
      assert.equal(
        NodeFS.existsSync(path.join(status.workingTree.rootPath!, "nested", "new.txt")),
        true,
      );
      yield* driver.commit(nestedCwd, "Commit nested selection", "", {
        stage: { filePaths: ["nested/new.txt", "nested/tracked.txt"] },
      });
      assert.equal(yield* git(cwd, ["status", "--porcelain"]), "M README.md");
    }),
  );

  it.effect("reports the linked worktree as the root of a nested directory in it", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const worktreePath = yield* makeTmpDir("git-vcs-driver-linked-");
      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add nested file"]);
      yield* git(cwd, ["worktree", "add", "-b", "feature/linked", worktreePath]);
      yield* writeTextFile(worktreePath, "nested/tracked.txt", "one\ntwo\n");
      yield* writeTextFile(worktreePath, "nested/new.txt", "new\n");
      const nestedCwd = (yield* Path.Path).join(worktreePath, "nested");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const status = yield* driver.statusDetails(nestedCwd);

      assert.deepEqual(status.workingTree.files, [
        { path: "nested/new.txt", insertions: 0, deletions: 0 },
        { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
      ]);
      assert.equal(
        NodeFS.realpathSync.native(status.workingTree.rootPath!),
        NodeFS.realpathSync.native(worktreePath),
      );
    }),
  );

  it.effect("reports combined staged and unstaged edits to the same file", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* writeTextFile(cwd, "feature.ts", "// line one\n");
      yield* git(cwd, ["add", "feature.ts"]);
      yield* git(cwd, ["commit", "-m", "add feature"]);
      yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n");
      yield* git(cwd, ["add", "feature.ts"]);
      yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n// line three\n");

      const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

      assert.equal(status.isRepo, true);
      assert.equal(status.hasWorkingTreeChanges, true);
      const file = status.workingTree.files.find((f) => f.path === "feature.ts");
      assert.ok(file);
      assert.equal(file.insertions, 2);
      assert.equal(file.deletions, 0);
    }),
  );

  it.effect("reports net file counts from the empty tree on unborn HEAD", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.initRepo({ cwd });
      yield* writeTextFile(cwd, "initial.ts", "// first file\n");
      yield* git(cwd, ["add", "initial.ts"]);
      yield* writeTextFile(cwd, "initial.ts", "// edited after staging\n");

      const status = yield* driver.statusDetailsLocal(cwd);

      assert.equal(status.isRepo, true);
      assert.deepStrictEqual(status.workingTree.files, [
        { path: "initial.ts", insertions: 1, deletions: 0 },
      ]);
    }),
  );
});

it.layer(layerTest)("Git upstream status", (it) => {
  it.effect("reports default-branch delta separately from upstream delta", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      yield* git(cwd, ["checkout", "-b", "feature/synced"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "feature.txt"]);
      yield* git(cwd, ["commit", "-m", "feature commit"]);
      yield* git(cwd, ["push", "-u", "origin", "feature/synced"]);

      const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

      assert.equal(status.hasUpstream, true);
      assert.equal(status.aheadCount, 0);
      assert.equal(status.behindCount, 0);
      assert.equal(status.aheadOfDefaultCount, 1);
    }),
  );

  it.effect("reports status on unborn HEAD without failing or dropping its upstream", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.initRepo({ cwd });
      const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);

      const status = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });

      assert.equal(status.isRepo, true);
      assert.equal(status.branch, initialBranch);
      assert.equal(status.hasUpstream, false);
      assert.equal(status.aheadCount, 0);
      assert.equal(status.behindCount, 0);

      const seed = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-remote-");
      yield* initRepoWithCommit(seed);
      yield* git(remote, ["init", "--bare"]);
      yield* git(seed, ["push", remote, `HEAD:refs/heads/${initialBranch}`]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["fetch", "origin"]);
      yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
      yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);
      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasUpstream, true);
    }),
  );

  it.effect("reports no branch while a clone has not checked out HEAD yet", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.initRepo({ cwd });
      // `git clone` points HEAD here until checkout; status then prints `branch.head (unknown)`.
      yield* (yield* FileSystem.FileSystem).writeFileString(
        NodePath.join(cwd, ".git", "HEAD"),
        "ref: refs/heads/.invalid\n",
      );

      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, null);
    }),
  );

  it.effect("records no failed span reading status of a repository without a remote", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["checkout", "-b", "feature"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const traced = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          spans.length = 0;
          const exit = yield* effect.pipe(Effect.withTracer(tracer), Effect.exit);
          const failedSpans = spans.flatMap((span) =>
            span.status._tag === "Ended" &&
            Exit.isFailure(span.status.exit) &&
            // A timer that loses its race ends interrupted; that is not a failed step.
            !(
              span.name === "AwakeTime.sleepAwake" &&
              Cause.hasInterruptsOnly(span.status.exit.cause)
            )
              ? [span.name]
              : [],
          );
          return { exit, failedSpans };
        });

      const status = yield* traced(driver.statusDetailsRemote(cwd));
      assert.isTrue(Exit.isSuccess(status.exit));
      assert.deepStrictEqual(status.failedSpans, []);

      // A caller that needs a remote still fails, in its own span.
      const fetch = yield* traced(driver.fetchRefCommit({ cwd, ref: "refs/pull/1/head" }));
      assert.include(
        Exit.isFailure(fetch.exit) ? Cause.pretty(fetch.exit.cause) : "",
        "No git remote is configured for this repository.",
      );
      assert.deepStrictEqual(fetch.failedSpans, ["GitVcsDriver.fetchRefCommit"]);
    }),
  );

  it.effect("does not start Git auto-maintenance from background upstream fetches", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      yield* git(cwd, ["repack", "-d"]);
      yield* writeTextFile(cwd, "second.txt", "second\n");
      yield* git(cwd, ["add", "second.txt"]);
      yield* git(cwd, ["commit", "-m", "second commit"]);
      yield* git(cwd, ["push"]);
      yield* git(cwd, ["repack", "-d"]);
      yield* git(cwd, ["config", "gc.autoPackLimit", "1"]);
      yield* git(cwd, ["config", "gc.autoDetach", "false"]);
      yield* git(cwd, ["config", "maintenance.autoDetach", "false"]);
      const packCount = git(cwd, ["count-objects", "-v"]).pipe(
        Effect.map((stdout) => stdout.match(/^packs: (\d+)$/m)?.[1]),
      );
      assert.equal(yield* packCount, "2");

      yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

      assert.equal(yield* packCount, "2");
    }),
  );

  it.effect("leaves FETCH_HEAD to the user's own pulls in background upstream fetches", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const updater = yield* makeTmpDir("git-vcs-driver-updater-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);

      yield* git(updater, ["clone", remote, "."]);
      yield* git(updater, ["config", "user.email", "test@test.com"]);
      yield* git(updater, ["config", "user.name", "Test"]);
      yield* writeTextFile(updater, "remote.txt", "remote\n");
      yield* git(updater, ["add", "remote.txt"]);
      yield* git(updater, ["commit", "-m", "remote commit"]);
      yield* git(updater, ["push", "origin", initialBranch]);
      const fetchHeadPath = (yield* Path.Path).join(cwd, ".git", "FETCH_HEAD");
      assert.equal(NodeFS.existsSync(fetchHeadPath), false);

      const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

      assert.equal(status.behindCount, 1);
      assert.equal(
        NodeFS.existsSync(fetchHeadPath),
        false,
        "background status fetch wrote .git/FETCH_HEAD, which an overlapping `git pull` merges from",
      );
    }),
  );

  it.effect("reads the default branch from the primary remote when it is not named origin", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-github-");
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["branch", "-M", "trunk"]);
      yield* git(cwd, ["remote", "add", "github", remote]);
      yield* git(cwd, ["push", "github", "trunk"]);
      yield* git(cwd, ["symbolic-ref", "refs/remotes/github/HEAD", "refs/remotes/github/trunk"]);
      yield* git(cwd, ["checkout", "-b", "main"]);
      yield* writeTextFile(cwd, "main.txt", "main\n");
      yield* git(cwd, ["add", "main.txt"]);
      yield* git(cwd, ["commit", "-m", "work on a branch named main"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const onMain = yield* driver.statusDetailsLocal(cwd);
      assert.isFalse(onMain.isDefaultBranch);
      assert.equal(yield* driver.countUnmergedCommits({ cwd }), 1);

      yield* git(cwd, ["checkout", "trunk"]);
      const onTrunk = yield* driver.statusDetailsLocal(cwd);
      assert.isTrue(onTrunk.isDefaultBranch);
      assert.isTrue((yield* driver.statusDetails(cwd)).isDefaultBranch);
    }),
  );

  it.effect("uses origin HEAD for default-branch detection with a non-origin upstream", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const origin = yield* makeTmpDir("git-vcs-driver-origin-");
      const upstream = yield* makeTmpDir("git-vcs-driver-upstream-");
      yield* initRepoWithCommit(cwd);
      yield* git(origin, ["init", "--bare"]);
      yield* git(upstream, ["init", "--bare"]);
      yield* git(cwd, ["branch", "-M", "main"]);
      yield* git(cwd, ["remote", "add", "origin", origin]);
      yield* git(cwd, ["remote", "add", "upstream", upstream]);
      yield* git(cwd, ["push", "origin", "main"]);
      yield* git(cwd, ["push", "upstream", "main"]);
      yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
      yield* git(cwd, ["checkout", "-b", "release"]);
      yield* writeTextFile(cwd, "release.txt", "release\n");
      yield* git(cwd, ["add", "release.txt"]);
      yield* git(cwd, ["commit", "-m", "release commit"]);
      yield* git(cwd, ["push", "-u", "upstream", "release"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        "refs/remotes/upstream/release",
      ]);

      const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

      assert.equal(status.branch, "release");
      assert.equal(status.upstreamRef, "upstream/release");
      assert.equal(status.isDefaultBranch, false);
    }),
  );

  it.effect("does not report a default branch the remote deleted after the clone", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-origin-");
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["branch", "-M", "development"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "origin", "development", "development:main"]);
      yield* git(cwd, ["remote", "set-head", "origin", "development"]);
      yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);
      yield* git(cwd, ["push", "origin", "--delete", "development"]);
      yield* git(cwd, ["fetch", "--prune", "origin"]);

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const defaultBranch = yield* driver.resolveDefaultBranchName(cwd, "origin");

      assert.notEqual(defaultBranch, "development");
      for (const refName of ["origin/HEAD", "HEAD~1", "main^", "@{-1}", "-", ":/fix"])
        assert.isNull(yield* driver.resolveWorktreeBaseRemote({ cwd, refName }));
      assert.deepEqual(
        yield* driver.resolveWorktreeBaseRemote({ cwd, refName: "feature/a\u00a0b" }),
        { remoteName: "origin", branchName: "feature/a\u00a0b" },
      );
    }),
  );

  it.effect.each(["checkout", "bare-backed worktree"] as const)(
    "uses the only remote's HEAD for default-branch detection without origin in a %s",
    (layout) =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;
        const source = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-github-");
        yield* initRepoWithCommit(source);
        yield* git(remote, ["init", "--bare"]);
        yield* git(source, ["branch", "-M", "trunk"]);
        yield* git(source, ["remote", "add", "github", remote]);
        yield* git(source, ["push", "-u", "github", "trunk"]);
        let cwd = source;
        if (layout === "bare-backed worktree") {
          const container = yield* makeTmpDir("git-vcs-driver-bare-");
          const gitDirArgs = ["--git-dir", path.join(container, "repo.git")];
          cwd = path.join(container, "trunk");
          yield* git(container, ["init", "--bare", "repo.git"]);
          yield* git(container, [...gitDirArgs, "config", "user.email", "test@test.com"]);
          yield* git(container, [...gitDirArgs, "config", "user.name", "Test"]);
          yield* git(container, [...gitDirArgs, "remote", "add", "github", remote]);
          yield* git(container, [...gitDirArgs, "fetch", "github"]);
          yield* git(container, [
            ...gitDirArgs,
            "worktree",
            "add",
            "--track",
            "-b",
            "trunk",
            cwd,
            "github/trunk",
          ]);
        }
        yield* git(cwd, ["symbolic-ref", "refs/remotes/github/HEAD", "refs/remotes/github/trunk"]);

        assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isDefaultBranch);
        const remoteStatus = yield* driver.statusDetailsRemote(cwd);
        assert.equal(remoteStatus.defaultBranch, "trunk");
        assert.isTrue(remoteStatus.isDefaultBranch);

        yield* git(cwd, ["remote", "add", "origin", remote]);
        assert.isNull((yield* driver.statusDetailsRemote(cwd)).defaultBranch);
      }),
  );

  it.effect("makes background upstream status fetches non-interactive", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const tempDir = yield* makeTmpDir("git-vcs-driver-ssh-env-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const sshLogPath = pathService.join(tempDir, "ssh-env.txt");
      const sshWrapperPath = yield* pathService.fromFileUrl(
        new URL("./testing/GitVcsDriverCore.fixture.sh", import.meta.url),
      );

      yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repo.git"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

      yield* Effect.gen(function* () {
        yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.deepEqual((yield* fileSystem.readFileString(sshLogPath)).trim().split(/\r?\n/), [
          "GCM_INTERACTIVE=never",
          "GIT_ASKPASS=",
          "GIT_TERMINAL_PROMPT=0",
          "SSH_ASKPASS=",
          "SSH_ASKPASS_REQUIRE=never",
        ]);
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...(yield* HostProcess.Environment),
          GIT_SSH: sshWrapperPath,
          GCM_INTERACTIVE: "always",
          GIT_ASKPASS: "git-askpass",
          GIT_TERMINAL_PROMPT: "1",
          SSH_ASKPASS: "ssh-askpass",
          SSH_ASKPASS_REQUIRE: "force",
          T3_TEST_SSH_ASKPASS_LOG: sshLogPath,
        }),
      );
    }),
  );

  it.effect("reuses the no-upstream fallback ahead count for default-branch delta", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "-u", "origin", initialBranch]);
      yield* git(cwd, ["checkout", "-b", "feature/no-upstream"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "feature.txt"]);
      yield* git(cwd, ["commit", "-m", "feature commit"]);

      const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

      assert.equal(status.hasUpstream, false);
      assert.equal(status.aheadCount, 1);
      assert.equal(status.behindCount, 0);
      assert.equal(status.aheadOfDefaultCount, 1);
    }),
  );
});
