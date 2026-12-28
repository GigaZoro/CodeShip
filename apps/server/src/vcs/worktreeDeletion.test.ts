// @effect-diagnostics nodeBuiltinImport:off -- These tests write to files between two steps of a removal, as another process would.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { processPipe } from "@t3tools/shared/testing/leftoverChild";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { preserveGroup, type SavedCopy } from "../workspace/worktreeBackup.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  git,
  initRepoWithCommit,
  layerTest,
  makeTmpDir,
  withGitFileProtocol,
  writeTextFile,
} from "./GitVcsDriverCore.testkit.ts";
import {
  deleteInstallRemains,
  DeletionFiles,
  isWorktreeDeletionError,
  prepareUnattendedRemoval,
} from "./worktreeDeletion.ts";

const COMMITTED = {
  ".gitignore": ".env\n.t3/\nnode_modules/\nnotes/private/\n",
  "bin/run.sh": "#!/bin/sh\n",
  "docs/guide.md": "# Guide\n",
  "docs/deep/er/page.md": "# Page\n",
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\n",
};
const SAVED = {
  ".env": "TOKEN=1\n",
  "notes/private/plan.txt": "the plan\n",
  "node_modules/.vitest/results.json": "{}\n",
};
const REBUILDABLE = {
  ".t3/setup-done": "marker\n",
  "node_modules/dep/index.js": "module.exports = 1;\n",
  "node_modules/dep/lib/deep.js": "module.exports = 2;\n",
  "node_modules/other/index.js": "module.exports = 3;\n",
};

/** Every entry with its inode, type, permissions and contents. */
const listTree = async (root: string) => {
  const tree: Record<string, string> = {};
  const visit = async (directory: string) => {
    for (const name of await NodeFSP.readdir(NodePath.join(root, directory))) {
      const relative = directory ? `${directory}/${name}` : name;
      const entry = NodePath.join(root, relative);
      const stat = await NodeFSP.lstat(entry, { bigint: true });
      const id = `${stat.ino} ${(stat.mode & 0o777n).toString(8)}`;
      if (stat.isSymbolicLink()) tree[relative] = `link ${id} ${await NodeFSP.readlink(entry)}`;
      else if (stat.isDirectory()) {
        tree[relative] = `folder ${id}`;
        await visit(relative);
      } else tree[relative] = `file ${id} ${await NodeFSP.readFile(entry, "latin1")}`;
    }
  };
  await visit("");
  return tree;
};
const namesIn = (folder: string) => Effect.promise(async () => Object.keys(await listTree(folder)));
const readText = (file: string) => Effect.promise(() => NodeFSP.readFile(file, "utf8"));
const exists = (target: string) =>
  Effect.promise(() =>
    NodeFSP.lstat(target).then(
      () => true,
      () => false,
    ),
  );

const makeCheckout = Effect.fn("test.makeCheckout")(function* (
  options: { readonly submodule?: "linked" | "embedded"; readonly copies?: boolean } = {},
) {
  const repo = yield* makeTmpDir("deletion-repo-");
  yield* initRepoWithCommit(repo);
  for (const [relative, contents] of Object.entries(COMMITTED))
    yield* writeTextFile(repo, relative, contents);
  yield* Effect.promise(async () => {
    await NodeFSP.chmod(NodePath.join(repo, "bin/run.sh"), 0o755);
    if (symlinksSupported) await NodeFSP.symlink("guide.md", NodePath.join(repo, "docs/latest"));
  });
  if (options.submodule) {
    const library = yield* makeTmpDir("deletion-library-");
    yield* initRepoWithCommit(library);
    yield* writeTextFile(library, "src/lib.ts", "export const lib = 1;\n");
    yield* git(library, ["add", "."]);
    yield* git(library, ["commit", "-m", "library"]);
    yield* git(repo, ["submodule", "add", NodeURL.pathToFileURL(library).href, "vendor/lib"]);
  }
  yield* git(repo, ["add", "."]);
  yield* git(repo, ["commit", "-m", "work"]);
  const parent = yield* Effect.flatMap(makeTmpDir("deletion-worktree-"), (folder) =>
    Effect.promise(() => NodeFSP.realpath(folder)),
  );
  const root = NodePath.join(parent, "feature");
  const library = NodePath.join(root, "vendor/lib");
  yield* git(repo, ["worktree", "add", "-b", "feature", root]);
  if (options.submodule) yield* git(root, ["submodule", "update", "--init"]);
  if (options.submodule === "embedded") {
    const modules = yield* git(library, ["rev-parse", "--absolute-git-dir"]);
    yield* git(library, ["config", "--unset", "core.worktree"]);
    yield* Effect.promise(async () => {
      await NodeFSP.unlink(NodePath.join(library, ".git"));
      await NodeFSP.rename(modules, NodePath.join(library, ".git"));
    });
  }
  for (const [relative, contents] of Object.entries({ ...SAVED, ...REBUILDABLE }))
    yield* writeTextFile(root, relative, contents);

  const backup = NodePath.join(parent, "backup");
  const copies: SavedCopy[] = [];
  yield* Effect.promise(async (signal) => {
    for (const relative of Object.keys(SAVED)) {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(backup, relative)), { recursive: true });
      const { dev, ino } = await NodeFSP.lstat(NodePath.join(root, relative), { bigint: true });
      await preserveGroup(
        root,
        backup,
        { names: [relative], inode: `${dev}/${ino}` },
        { limit: options.copies ? 1n : 1_000n, link: NodeFSP.link },
        copies,
        signal,
      );
    }
  });
  assert.lengthOf(copies, options.copies ? Object.keys(SAVED).length : 0);
  const metadata = yield* Effect.flatMap(git(root, ["rev-parse", "--absolute-git-dir"]), (folder) =>
    Effect.promise(() => NodeFSP.realpath(folder)),
  );
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const target = {
    operation: "test.deletion",
    worktreePath: root,
    backup: { root: backup, copies },
    execute: driver.execute,
    awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
  };
  return { repo, parent, root, library, metadata, backup, target };
});
type Checkout = Effect.Success<ReturnType<typeof makeCheckout>>;

/** The checkout and its Git metadata, to the inode. */
const stateOf = async ({ root, metadata }: Checkout) => ({
  checkout: await listTree(root),
  metadata: await listTree(metadata),
});

type Hook = (from: string, to: string) => Promise<unknown> | void;
interface Hooks {
  readonly beforeRename?: Hook;
  readonly afterRename?: Hook;
  readonly beforeUnlink?: (target: string) => Promise<unknown> | void;
}
const prepare = ({ target }: Checkout, hooks: Hooks = {}) =>
  prepareUnattendedRemoval(target).pipe(
    Effect.provideService(DeletionFiles, {
      rename: async (from, to) => {
        await hooks.beforeRename?.(String(from), String(to));
        await NodeFSP.rename(from, to);
        await hooks.afterRename?.(String(from), String(to));
      },
      unlink: async (target) => {
        await hooks.beforeUnlink?.(String(target));
        await NodeFSP.unlink(target);
      },
    }),
  );

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
  if (failure?._tag !== "Some" || !isWorktreeDeletionError(failure.value))
    return assert.fail(`Expected a stopped removal, got ${String(exit)}`);
  return failure.value;
};
const author = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];

it.layer(layerTest)("removing a checkout nobody is watching", (it) => {
  it.effect.each([
    ["linked backups", {}],
    ["independent backup copies", { copies: true }],
    ["a submodule", { submodule: "linked" }],
    ["a submodule with a Git folder of its own", { submodule: "embedded" }],
  ] as const)("leaves only the branch and the backup (%s)", ([, options]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(options);
      const removal = yield* prepare(checkout);

      yield* removal.remove;

      assert.deepEqual(removal.submodules, "submodule" in options ? [checkout.library] : []);
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(checkout.parent)), ["backup"]);
      assert.isFalse(yield* exists(checkout.metadata));
      assert.isFalse(yield* exists(removal.aside.metadata));
      assert.notInclude(yield* git(checkout.repo, ["worktree", "list", "--porcelain"]), "feature");
      for (const [relative, contents] of Object.entries(SAVED))
        assert.equal(yield* readText(NodePath.join(checkout.backup, relative)), contents);
      assert.equal(
        yield* git(checkout.repo, ["show", "refs/heads/feature:src/a.ts"]),
        COMMITTED["src/a.ts"].trim(),
      );
    }).pipe(withGitFileProtocol),
  );

  const inRoot =
    (relative: string, act: (file: string) => Promise<unknown>) =>
    ({ root }: Checkout) =>
      act(NodePath.join(root, relative));
  const replace = (contents: string) => async (file: string) => {
    await NodeFSP.writeFile(`${file}.tmp`, contents);
    await NodeFSP.rename(`${file}.tmp`, file);
  };
  const write = (contents: string) => (file: string) => NodeFSP.writeFile(file, contents);
  it.effect.each([
    ["a committed file is edited", "src/a.ts", inRoot("src/a.ts", write("edited\n"))],
    ["a committed file is replaced", "src/a.ts", inRoot("src/a.ts", replace("replaced\n"))],
    ["a committed file is deleted", "docs/guide.md", inRoot("docs/guide.md", NodeFSP.unlink)],
    [
      "a file changes and gets its old time back",
      "src/a.ts",
      inRoot("src/a.ts", async (file) => {
        const { atime, mtime } = await NodeFSP.stat(file);
        await NodeFSP.writeFile(file, COMMITTED["src/a.ts"].replace("1", "9"));
        await NodeFSP.utimes(file, atime, mtime);
      }),
    ],
    ["a file appears", "src/new.ts", inRoot("src/new.ts", write("new\n"))],
    ["a backed-up file is replaced", ".env", inRoot(".env", replace("TOKEN=2\n"))],
    [
      "an ignored file appears",
      "notes/private/late.txt",
      inRoot("notes/private/late.txt", write("late\n")),
    ],
    [
      "a file appears in the install",
      "node_modules/late.txt",
      inRoot("node_modules/late.txt", write("late\n")),
    ],
    [
      "a file appears in the Git metadata",
      ".git/late",
      ({ metadata }: Checkout) => write("late\n")(NodePath.join(metadata, "late")),
    ],
  ] as const)("stops with everything as it was when %s", ([, changed, edit]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout);
      yield* Effect.promise(() => edit(checkout));
      const expected = yield* Effect.promise(() => stateOf(checkout));

      const exit = yield* Effect.exit(removal.remove);

      assert.deepInclude(failureOf(exit), {
        reason: `files changed during removal (${changed})`,
        refused: true,
        restored: true,
      });
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
      assert.deepEqual((yield* Effect.promise(() => NodeFSP.readdir(checkout.parent))).sort(), [
        "backup",
        "feature",
      ]);
    }),
  );

  it.effect.each([
    [
      "a commit in the checkout",
      "linked",
      ({ root }: Checkout) => git(root, [...author, "commit", "--allow-empty", "-m", "late"]),
    ],
    [
      "a commit in a submodule",
      "linked",
      ({ library }: Checkout) => git(library, [...author, "commit", "--allow-empty", "-m", "late"]),
    ],
    [
      "a stash in a submodule",
      "linked",
      ({ library }: Checkout) =>
        writeTextFile(library, "work.txt", "only copy\n").pipe(
          Effect.andThen(git(library, [...author, "stash", "push", "--include-untracked"])),
        ),
    ],
    [
      "a stash in a submodule with a Git folder of its own",
      "embedded",
      ({ library }: Checkout) =>
        writeTextFile(library, "work.txt", "only copy\n").pipe(
          Effect.andThen(git(library, [...author, "stash", "push", "--include-untracked"])),
        ),
    ],
  ] as const)("keeps %s made since the checks", ([, submodule, work]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ submodule });
      const removal = yield* prepare(checkout);
      yield* work(checkout);
      const expected = yield* Effect.promise(() => stateOf(checkout));

      const exit = yield* Effect.exit(removal.remove);

      assert.deepInclude(failureOf(exit), { refused: true, restored: true });
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
      yield* git(checkout.library, ["fsck"]);
    }).pipe(withGitFileProtocol),
  );

  it.effect("stops when a backup no longer matches its file", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ copies: true });
      const removal = yield* prepare(checkout);
      const expected = yield* Effect.promise(() => stateOf(checkout));
      yield* writeTextFile(checkout.backup, ".env", "TOKEN=0\n");

      const exit = yield* Effect.exit(removal.remove);

      assert.deepInclude(failureOf(exit), { restored: true });
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
    }),
  );

  it.effect.each([
    ["a file nobody committed or saved", "notes/late.txt"],
    ["the marker of a running setup", ".t3/setup-running"],
    ["a file named like an install", "src/node_modules"],
  ] as const)("refuses %s", ([, relative]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* writeTextFile(checkout.root, relative, "only copy\n");

      const exit = yield* Effect.exit(prepare(checkout));

      assert.deepInclude(failureOf(exit), {
        reason: `has a file that is neither committed nor backed up (${relative})`,
        refused: true,
        restored: true,
      });
    }),
  );

  it.effect("refuses a file in the folder of a submodule that was never checked out", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const head = yield* git(checkout.root, ["rev-parse", "HEAD"]);
      yield* git(checkout.root, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
      yield* git(checkout.root, [...author, "commit", "-m", "module"]);
      yield* writeTextFile(checkout.root, "module/private.txt", "only copy\n");

      const exit = yield* Effect.exit(prepare(checkout));

      assert.equal(
        failureOf(exit).reason,
        "has a file that is neither committed nor backed up (module/private.txt)",
      );
    }),
  );

  const ignoresCase = isWindowsHost || isDarwinHost;
  it.effect.skipIf(ignoresCase)(
    "refuses a file that differs from a committed one only in case",
    () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        yield* git(checkout.root, ["config", "core.ignorecase", "true"]);
        yield* writeTextFile(checkout.root, "src/A.ts", "only copy\n");

        const exit = yield* Effect.exit(prepare(checkout));

        assert.include(failureOf(exit).reason, "(src/A.ts)");
      }),
  );
  it.effect.runIf(ignoresCase)("deletes a committed file that has another case on the disk", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const file = (name: string) => NodePath.join(checkout.root, "src", name);
      yield* Effect.promise(() => NodeFSP.rename(file("a.ts"), file("A.ts")));
      const removal = yield* prepare(checkout);

      yield* removal.remove;

      assert.isFalse(yield* exists(checkout.root));
      assert.isFalse(yield* exists(removal.aside.checkout));
    }),
  );

  it.effect("refuses a locked worktree", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* git(checkout.repo, ["worktree", "lock", "--reason", "on a stick", checkout.root]);

      const exit = yield* Effect.exit(prepare(checkout));

      assert.include(failureOf(exit).reason, "The worktree is locked: on a stick");
    }),
  );

  it.effect("refuses a folder that Git lists somewhere else", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const copy = NodePath.join(checkout.parent, "copy");
      yield* Effect.promise(() => NodeFSP.cp(checkout.root, copy, { recursive: true }));

      const exit = yield* Effect.exit(
        prepare({ ...checkout, target: { ...checkout.target, worktreePath: copy } }),
      );

      assert.include(failureOf(exit).reason, "Git does not list this folder as a worktree");
    }),
  );

  it.effect("ignores links another checkout adds to and removes from shared packages", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const elsewhere = (name: string) => NodePath.join(checkout.parent, name);
      const link = (name: string, to: string) =>
        NodeFSP.link(NodePath.join(checkout.root, "node_modules", name), elsewhere(to));
      yield* Effect.promise(() => link("dep/index.js", "before"));
      const removal = yield* prepare(checkout);
      yield* Effect.promise(async () => {
        await NodeFSP.unlink(elsewhere("before"));
        await link("other/index.js", "after");
      });

      yield* removal.remove;

      assert.equal(yield* readText(elsewhere("after")), REBUILDABLE["node_modules/other/index.js"]);
      assert.isFalse(yield* exists(removal.aside.checkout));
    }),
  );

  it.effect("deletes a file that has names in two folders", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      // The deeper name goes first, which changes the link count and time of the other.
      yield* Effect.promise(() =>
        NodeFSP.link(
          NodePath.join(checkout.root, "src/a.ts"),
          NodePath.join(checkout.root, "docs/deep/er/alias.ts"),
        ),
      );
      yield* git(checkout.root, ["add", "docs"]);
      const removal = yield* prepare(checkout);

      yield* removal.remove;

      assert.isFalse(yield* exists(removal.aside.checkout));
    }),
  );

  const deepest = NodePath.join("docs", "deep", "er", "page.md");
  it.effect("leaves what was written after the comparison in the folder it moved aside", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      let aside = "";
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          if (!target.endsWith(deepest)) return;
          await NodeFSP.writeFile(NodePath.join(aside, "notes/private/late.txt"), "late\n");
          await NodeFSP.writeFile(NodePath.join(aside, "src/a.ts"), "edited\n");
        },
      });
      aside = removal.aside.checkout;

      yield* removal.remove;

      assert.deepEqual((yield* namesIn(aside)).sort(), [
        "notes",
        "notes/private",
        "notes/private/late.txt",
        "src",
        "src/a.ts",
      ]);
      assert.equal(yield* readText(NodePath.join(aside, "src/a.ts")), "edited\n");
      assert.isFalse(yield* exists(checkout.root));
    }),
  );

  it.effect("deletes nothing through a link that replaced a folder", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const moved = NodePath.join(checkout.parent, "moved");
      let aside = "";
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          if (!target.endsWith(deepest)) return;
          await NodeFSP.rename(NodePath.join(aside, "src"), moved);
          // Only Windows reads the type: a junction needs no extra rights there.
          await NodeFSP.symlink(moved, NodePath.join(aside, "src"), "junction");
        },
      });
      aside = removal.aside.checkout;

      yield* removal.remove;

      assert.deepEqual(yield* namesIn(moved), ["a.ts", "b.ts"]);
    }),
  );

  it.effect("takes no install through a link that replaced a folder", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* writeTextFile(checkout.root, "app/node_modules/dep/index.js", "module.exports = 4;\n");
      const elsewhere = NodePath.join(checkout.parent, "elsewhere");
      yield* writeTextFile(elsewhere, "node_modules/theirs/index.js", "module.exports = 5;\n");
      const removal = yield* prepare(checkout, {
        // The first install to go. The folder of the second one is replaced meanwhile.
        beforeRename: async (from) => {
          if (from !== NodePath.join(removal.aside.checkout, "node_modules")) return;
          const app = NodePath.join(removal.aside.checkout, "app");
          await NodeFSP.rename(app, NodePath.join(checkout.parent, "moved"));
          await NodeFSP.symlink(elsewhere, app, "junction");
        },
      });

      yield* removal.remove;

      assert.include(yield* namesIn(elsewhere), "node_modules/theirs/index.js");
    }),
  );

  it.effect("leaves a file that cannot be deleted and deletes the rest", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout, {
        beforeUnlink: (target) => {
          if (target.endsWith("a.ts")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        },
      });

      yield* removal.remove;

      assert.deepEqual(yield* namesIn(removal.aside.checkout), ["src", "src/a.ts"]);
      assert.isFalse(yield* exists(removal.aside.metadata));
    }),
  );

  it.effect("leaves a checkout alone that was made again at the same path", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout, {
        afterRename: async (from) => {
          if (from !== checkout.root) return;
          await NodeFSP.mkdir(checkout.root);
          await NodeFSP.writeFile(NodePath.join(checkout.root, ".env"), "new\n");
        },
      });

      yield* removal.remove;

      assert.deepEqual(yield* namesIn(checkout.root), [".env"]);
      assert.isFalse(yield* exists(removal.aside.checkout));
    }),
  );

  it.effect.each(["metadata", "root"] as const)(
    "moves everything back when it is interrupted while the %s folder moves",
    (folder) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const removal = yield* prepare(checkout, {
          beforeRename: async (from) => {
            if (from !== checkout[folder]) return;
            reached.resolve();
            await resume.promise;
          },
        });
        const expected = yield* Effect.promise(() => stateOf(checkout));
        const running = yield* Effect.forkChild(removal.remove);
        yield* Effect.promise(() => reached.promise);
        const interruption = yield* Effect.forkChild(Fiber.interrupt(running));
        yield* Effect.yieldNow;
        resume.resolve();
        yield* Fiber.join(interruption);

        assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
        assert.isFalse(yield* exists(removal.aside.checkout));
        assert.isFalse(yield* exists(removal.aside.metadata));
      }),
  );

  it.effect("finishes when it is interrupted after the comparison", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          if (!target.endsWith(deepest)) return;
          reached.resolve();
          await resume.promise;
        },
      });
      const running = yield* Effect.forkChild(removal.remove);
      yield* Effect.promise(() => reached.promise);
      const interruption = yield* Effect.forkChild(Fiber.interrupt(running));
      yield* Effect.yieldNow;
      resume.resolve();
      yield* Fiber.join(interruption);

      assert.isFalse(yield* exists(checkout.root));
      assert.isFalse(yield* exists(removal.aside.checkout));
      assert.isFalse(yield* exists(removal.aside.metadata));
    }),
  );

  it.effect("deletes the installs an earlier removal left, and nothing else", () =>
    Effect.gen(function* () {
      const parent = yield* makeTmpDir("deletion-remains-");
      yield* writeTextFile(parent, "one.t3-removed-installs-0a1b2c3d/0/dep/index.js", "1\n");
      yield* writeTextFile(parent, "two.t3-removed-0a1b2c3d/src/a.ts", "only copy\n");

      yield* deleteInstallRemains(parent);

      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(parent)), [
        "two.t3-removed-0a1b2c3d",
      ]);
    }),
  );

  it.effect("deletes installed packages a few files at a time", () =>
    Effect.gen(function* () {
      const parent = yield* makeTmpDir("deletion-remains-");
      const files = Array.from({ length: 40 }, (_, index) => `${index % 5}/${index}.js`);
      for (const file of files)
        yield* writeTextFile(parent, `one.t3-removed-installs-0a1b2c3d/${file}`, "1\n");
      let running = 0;
      const counts: number[] = [];

      yield* deleteInstallRemains(parent).pipe(
        Effect.provideService(DeletionFiles, {
          rename: NodeFSP.rename,
          unlink: async (target) => {
            counts.push(++running);
            await NodeFSP.unlink(target);
            running--;
          },
        }),
      );

      assert.lengthOf(counts, files.length);
      assert.isAtMost(Math.max(...counts), 8);
    }),
  );

  it.effect("deletes the next install when a file of the first one stays", () =>
    Effect.gen(function* () {
      const parent = yield* makeTmpDir("deletion-remains-");
      yield* writeTextFile(parent, "one.t3-removed-installs-0a1b2c3d/0/busy.js", "1\n");
      yield* writeTextFile(parent, "two.t3-removed-installs-0a1b2c3d/0/index.js", "2\n");

      yield* deleteInstallRemains(parent).pipe(
        Effect.provideService(DeletionFiles, {
          rename: NodeFSP.rename,
          unlink: async (target) => {
            if (String(target).endsWith("busy.js"))
              throw Object.assign(new Error("busy"), { code: "EBUSY" });
            await NodeFSP.unlink(target);
          },
        }),
      );

      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(parent)), [
        "one.t3-removed-installs-0a1b2c3d",
      ]);
    }),
  );

  it.effect.runIf(symlinksSupported)("deletes nothing behind a link named like an install", () =>
    Effect.gen(function* () {
      const parent = yield* makeTmpDir("deletion-remains-");
      const elsewhere = yield* makeTmpDir("deletion-elsewhere-");
      yield* writeTextFile(elsewhere, "index.js", "only copy\n");
      yield* Effect.promise(() =>
        NodeFSP.symlink(
          elsewhere,
          NodePath.join(parent, "one.t3-removed-installs-0a1b2c3d"),
          "junction",
        ),
      );

      yield* deleteInstallRemains(parent);

      assert.deepEqual(yield* namesIn(elsewhere), ["index.js"]);
    }),
  );
});

// On the real clock: Windows gets a few more tries to move a folder back.
it.layer(layerTest, { excludeTestServices: true })("a checkout that cannot be moved", (it) => {
  it.effect("says where the checkout is when another one took its path", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout, {
        afterRename: async (from, to) => {
          if (from !== checkout.root) return;
          await NodeFSP.writeFile(NodePath.join(to, "src/a.ts"), "edited\n");
          await NodeFSP.mkdir(checkout.root);
          await NodeFSP.writeFile(NodePath.join(checkout.root, ".env"), "new\n");
        },
      });
      const { checkout: before } = yield* Effect.promise(() => stateOf(checkout));

      const exit = yield* Effect.exit(removal.remove);

      const failure = failureOf(exit);
      assert.isFalse(failure.restored);
      assert.include(failure.reason, removal.aside.checkout);
      assert.include(failure.reason, removal.aside.metadata);
      assert.deepEqual(yield* namesIn(checkout.root), [".env"]);
      assert.deepEqual(yield* namesIn(removal.aside.checkout), Object.keys(before));
    }),
  );

  it.effect.runIf(isWindowsHost)("deletes nothing while a process works in the checkout", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pipe = yield* processPipe;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            "const s = require('node:net').connect(process.argv[1], () => s.write(String(process.pid)));" +
              " s.on('error', () => {}); s.on('close', () => process.exit());",
            pipe.path,
          ],
          { cwd: checkout.root },
        ),
      );
      yield* pipe.started;
      const removal = yield* prepare(checkout);
      const expected = yield* Effect.promise(() => stateOf(checkout));

      const exit = yield* Effect.exit(removal.remove);
      yield* child.kill();

      assert.deepInclude(failureOf(exit), { refused: false, restored: true });
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
    }),
  );
});
