// @effect-diagnostics nodeBuiltinImport:off -- These tests write to files between two steps of a removal, as another process would.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import type { GitCommandError } from "@t3tools/contracts/git";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { processPipe } from "@t3tools/shared/testing/leftoverChild";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { preserveGroup, type SavedCopy } from "../workspace/worktreeBackup.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  commitInitialRepo,
  git,
  gitHasReftable,
  initRepoWithCommit,
  layerTest,
  makeTmpDir,
  withGitFileProtocol,
  writeTextFile,
} from "./GitVcsDriverCore.testkit.ts";
import {
  DeletionFiles,
  isWorktreeDeletionError,
  prepareUnattendedRemoval,
  recoverRemovals,
  undoStoppedRemovals,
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

const LEFTOVERS = "Holds files that changed during the removal or could not be deleted";

const makeCheckout = Effect.fn("test.makeCheckout")(function* (
  options: {
    readonly submodule?: "linked" | "embedded";
    readonly copies?: boolean;
    readonly reftable?: boolean;
  } = {},
) {
  const repo = yield* makeTmpDir("deletion-repo-");
  if (options.reftable) yield* commitInitialRepo(repo, ["--ref-format=reftable"]);
  else yield* initRepoWithCommit(repo);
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
  const records = yield* makeTmpDir("deletion-records-");
  const target = {
    operation: "test.deletion",
    worktreePath: root,
    backup: { root: backup, copies },
    records,
    execute: driver.execute,
    awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
  };
  return { repo, parent, root, library, metadata, backup, records, target };
});
type Checkout = Effect.Success<ReturnType<typeof makeCheckout>>;

/** The checkout and its Git metadata, to the inode. */
const stateOf = async ({ root, metadata }: Checkout) => ({
  checkout: await listTree(root),
  metadata: await listTree(metadata),
});

/** What a removal left: folders beside the checkout, the Git metadata it moved, and its record. */
const leftOf = ({ repo, parent, records }: Checkout) =>
  Effect.promise(async () => [
    ...(await NodeFSP.readdir(parent)).filter((name) => name.includes(".t3-removed-")),
    ...(await NodeFSP.readdir(NodePath.join(repo, ".git"))).filter((name) =>
      name.startsWith("t3-removed-"),
    ),
    ...(await NodeFSP.readdir(records)),
  ]);

type Hook = (from: string, to: string) => Promise<unknown> | void;
interface Hooks {
  readonly beforeRename?: Hook;
  readonly afterRename?: Hook;
  readonly beforeUnlink?: (target: string) => Promise<unknown> | void;
}
const withHooks = (hooks: Hooks) => {
  const files: typeof DeletionFiles.Service = {
    rename: async (from, to) => {
      await hooks.beforeRename?.(String(from), String(to));
      await NodeFSP.rename(from, to);
      await hooks.afterRename?.(String(from), String(to));
    },
    unlink: async (target) => {
      await hooks.beforeUnlink?.(String(target));
      await NodeFSP.unlink(target);
    },
  };
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, DeletionFiles, files);
};
/** `aside` names where the two folders went, from the moment each of them moves. */
const prepare = Effect.fn("test.prepare")(function* (checkout: Checkout, hooks: Hooks = {}) {
  const aside = { checkout: "", metadata: "" };
  const hooked = withHooks({
    ...hooks,
    beforeRename: async (from, to) => {
      if (from === checkout.root) aside.checkout = to;
      if (from === checkout.metadata) aside.metadata = to;
      await hooks.beforeRename?.(from, to);
    },
  });
  const { submodules, remove } = yield* hooked(prepareUnattendedRemoval(checkout.target));
  return { submodules, remove: hooked(remove), aside };
});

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

      assert.isNull(yield* removal.remove);

      assert.deepEqual(removal.submodules, "submodule" in options ? [checkout.library] : []);
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(checkout.parent)), ["backup"]);
      assert.isFalse(yield* exists(checkout.metadata));
      assert.deepEqual(yield* leftOf(checkout), []);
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
      assert.deepEqual(yield* leftOf(checkout), []);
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
      assert.deepEqual(yield* leftOf(checkout), []);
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
      assert.deepEqual(yield* leftOf(checkout), []);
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

      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  const deepest = NodePath.join("docs", "deep", "er", "page.md");
  it.effect("leaves what was written after the comparison in the folder it moved aside", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          if (!target.endsWith(deepest)) return;
          const { checkout: aside } = removal.aside;
          await NodeFSP.writeFile(NodePath.join(aside, "notes/private/late.txt"), "late\n");
          await NodeFSP.writeFile(NodePath.join(aside, "src/a.ts"), "edited\n");
        },
      });

      const left = yield* removal.remove;

      const { checkout: aside } = removal.aside;
      assert.deepEqual(left, {
        worktreePath: checkout.root,
        whole: false,
        places: [aside],
        reason: LEFTOVERS,
      });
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
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          if (!target.endsWith(deepest)) return;
          const { checkout: aside } = removal.aside;
          await NodeFSP.rename(NodePath.join(aside, "src"), moved);
          // Only Windows reads the type: a junction needs no extra rights there.
          await NodeFSP.symlink(moved, NodePath.join(aside, "src"), "junction");
        },
      });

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
      assert.deepEqual(yield* leftOf(checkout), []);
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
        assert.deepEqual(yield* leftOf(checkout), []);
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
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  it.effect("says what is left when a file of the installed packages stays", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout, {
        beforeUnlink: (target) => {
          if (target.endsWith(NodePath.join("other", "index.js"))) throw new Error("denied");
        },
      });

      const left = yield* removal.remove;

      const [installs, record, ...others] = yield* leftOf(checkout);
      assert.lengthOf(others, 0);
      assert.deepEqual(left, {
        worktreePath: checkout.root,
        whole: false,
        places: [NodePath.join(checkout.parent, installs!)],
        reason: LEFTOVERS,
      });
      assert.match(record!, /\.json$/);
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  it.effect("deletes installed packages a few files at a time", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      for (let index = 0; index < 40; index++)
        yield* writeTextFile(checkout.root, `node_modules/${index % 5}/${index}.js`, "1\n");
      let running = 0;
      const counts: number[] = [];

      yield* prepareUnattendedRemoval(checkout.target).pipe(
        Effect.flatMap(({ remove }) => remove),
        Effect.provideService(DeletionFiles, {
          rename: NodeFSP.rename,
          unlink: async (target) => {
            counts.push(++running);
            await NodeFSP.unlink(target);
            running--;
          },
        }),
      );

      assert.isAtLeast(counts.length, 40);
      assert.isAtMost(Math.max(...counts), 8);
    }),
  );

  it.effect("deletes nothing through a link that replaced the installed packages", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const elsewhere = NodePath.join(checkout.parent, "elsewhere");
      for (const name of ["0/dep/index.js", "0/other/index.js"])
        yield* writeTextFile(elsewhere, `t3-removed-packages/${name}`, "only copy\n");
      const expected = yield* namesIn(elsewhere);
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          const nested = NodePath.join("t3-removed-packages", "0", "dep", "lib", "deep.js");
          if (!target.endsWith(nested)) return;
          const installs = target.slice(0, -nested.length - 1);
          await NodeFSP.rename(installs, NodePath.join(checkout.parent, "moved"));
          await NodeFSP.symlink(elsewhere, installs, "junction");
        },
      });

      yield* removal.remove;

      assert.deepEqual(yield* namesIn(elsewhere), expected);
    }),
  );

  const ignoresPermissions = isWindowsHost || process.getuid?.() === 0;
  for (const folder of [".", "bin", "node_modules/dep/lib", ".git/logs"])
    it.effect.skipIf(isWindowsHost)(`moves nothing when ${folder} is read-only`, () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const target = folder.startsWith(".git/")
          ? NodePath.join(checkout.metadata, folder.slice(".git/".length))
          : NodePath.join(checkout.root, folder);
        yield* Effect.promise(() => NodeFSP.chmod(target, 0o555));
        const expected = yield* Effect.promise(() => stateOf(checkout));

        const exit = yield* Effect.exit(prepare(checkout));

        const found = yield* Effect.promise(() => stateOf(checkout));
        yield* Effect.promise(() => NodeFSP.chmod(target, 0o755));
        assert.deepInclude(failureOf(exit), {
          reason: `has a read-only folder (${folder})`,
          refused: true,
          restored: true,
        });
        assert.deepEqual(found, expected);
      }),
    );

  it.effect.each(["new folder", "link to it"] as const)(
    "deletes nothing in a folder that a %s replaced during the deletion",
    (kind) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const moved = NodePath.join(checkout.parent, "moved");
        const removal = yield* prepare(checkout, {
          beforeUnlink: async (target) => {
            if (!target.endsWith(deepest)) return;
            const bin = NodePath.join(removal.aside.checkout, "bin");
            await NodeFSP.rename(bin, moved);
            if (kind === "link to it") await NodeFSP.symlink(moved, bin, "junction");
            else await NodeFSP.mkdir(bin);
          },
        });

        const left = yield* removal.remove;

        assert.deepEqual(left?.places, [removal.aside.checkout]);
        assert.deepEqual(yield* namesIn(removal.aside.checkout), ["bin"]);
        assert.deepEqual(yield* namesIn(moved), ["run.sh"]);
      }),
  );

  it.effect.skipIf(ignoresPermissions)("changes no folder outside the checkout to delete it", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const parentMode = Effect.promise(async () => (await NodeFSP.stat(checkout.parent)).mode);
      const before = yield* parentMode;
      const removal = yield* prepare(checkout, {
        beforeUnlink: () => NodeFSP.chmod(checkout.parent, 0o555),
      });

      const left = yield* removal.remove;
      const during = yield* parentMode;
      yield* Effect.promise(() => NodeFSP.chmod(checkout.parent, before));

      assert.equal(during & 0o777, 0o555);
      assert.deepInclude(left, { worktreePath: checkout.root, whole: false });
    }),
  );

  it.effect("keeps a file whose backup goes while the checkout is deleted", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout, {
        beforeUnlink: async (target) => {
          if (target.endsWith(deepest))
            await NodeFSP.unlink(NodePath.join(checkout.backup, ".env"));
        },
      });

      const left = yield* removal.remove;

      assert.deepEqual(left?.places, [removal.aside.checkout]);
      assert.deepEqual(yield* namesIn(removal.aside.checkout), [".env"]);
    }),
  );

  it.effect("keeps a checkout that is locked at any step of the inspection", () =>
    Effect.gen(function* () {
      let calls = 0;
      for (let step = 1; step === 1 || calls >= step; step++) {
        const checkout = yield* makeCheckout();
        const { execute } = checkout.target;
        const lock = execute({
          operation: "test.lock",
          cwd: checkout.repo,
          args: ["worktree", "lock", checkout.root],
        });
        calls = 0;
        const target: Checkout["target"] = {
          ...checkout.target,
          execute: (input) =>
            execute(input).pipe(Effect.tap(() => (++calls === step ? lock : Effect.void))),
        };

        const exit = yield* prepare({ ...checkout, target }).pipe(
          Effect.flatMap(({ remove }) => remove),
          Effect.exit,
        );

        if (calls < step) assert.isTrue(Exit.isSuccess(exit));
        else {
          assert.deepInclude(failureOf(exit), { restored: true });
          assert.include(yield* namesIn(checkout.root), "src/a.ts");
          assert.include(yield* namesIn(checkout.metadata), "locked");
        }
      }
    }),
  );

  it.effect("refuses a checkout whose Git settings name another folder", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* git(checkout.repo, ["config", "extensions.worktreeConfig", "true"]);
      yield* git(checkout.root, ["config", "--worktree", "core.worktree", checkout.repo]);
      yield* writeTextFile(checkout.root, "src/a.ts", "edited\n");

      const exit = yield* Effect.exit(prepare(checkout));

      const { reason, refused } = failureOf(exit);
      assert.include(reason, "Git reads another folder in its place");
      assert.isTrue(refused);
    }),
  );

  it.effect("refuses a submodule whose Git settings name another folder", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ submodule: "linked" });
      const elsewhere = yield* makeTmpDir("deletion-elsewhere-");
      yield* git(checkout.library, ["config", "core.worktree", elsewhere]);

      const exit = yield* Effect.exit(prepare(checkout));

      assert.include(failureOf(exit).reason, "Git reads another folder in its place");
    }).pipe(withGitFileProtocol),
  );

  it.effect.runIf(symlinksSupported)(
    "refuses a folder that uses the .git of another worktree",
    () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const original = NodePath.join(checkout.parent, "original");
        yield* git(checkout.repo, ["worktree", "move", checkout.root, original]);
        yield* Effect.promise(async () => {
          await NodeFSP.cp(original, checkout.root, { recursive: true });
          await NodeFSP.unlink(NodePath.join(checkout.root, ".git"));
          await NodeFSP.symlink(
            NodePath.join(original, ".git"),
            NodePath.join(checkout.root, ".git"),
          );
        });

        const exit = yield* Effect.exit(prepare(checkout));

        assert.include(failureOf(exit).reason, "Git does not list this folder as a worktree");
      }),
  );

  it.effect("moves nothing when it cannot keep a record", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const records = NodePath.join(checkout.repo, "src/a.ts");
      const removal = yield* prepare({ ...checkout, target: { ...checkout.target, records } });
      const expected = yield* Effect.promise(() => stateOf(checkout));

      const exit = yield* Effect.exit(removal.remove);

      assert.deepInclude(failureOf(exit), { refused: false, restored: true });
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
      assert.equal(removal.aside.metadata, "");
    }),
  );

  it.effect("says where the metadata is when an interrupted removal cannot move it back", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const removal = yield* prepare(checkout, {
        beforeRename: async (from, to) => {
          if (to === checkout.metadata) throw new Error("denied");
          if (from !== checkout.root) return;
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

      const failure = failureOf(yield* Fiber.await(running));
      assert.isFalse(failure.restored);
      assert.include(failure.reason, removal.aside.metadata);
      assert.isTrue(yield* exists(checkout.root));
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), expected);
    }),
  );

  /** Stops a removal for good at one step, as a server that dies there does. */
  const inMetadata = (relative: string) => (checkout: Checkout) =>
    writeTextFile(checkout.metadata, relative, "only copy\n");
  const inGit =
    (...commands: ReadonlyArray<ReadonlyArray<string>>) =>
    ({ root }: Checkout) =>
      Effect.forEach(commands, (args) => git(root, args), { discard: true });
  const stoppedGit =
    (...args: ReadonlyArray<string>) =>
    ({ root }: Checkout) =>
      Effect.exit(git(root, [...author, ...args])).pipe(
        Effect.map((exit) => assert.isTrue(Exit.isFailure(exit), "Git did not stop")),
      );
  const only = (name: string) => `has Git data that only this checkout holds (${name})`;
  const ownSetting = (name: string, value: string): readonly [string, Arrange] => [
    `has Git settings that only this checkout holds (${name})`,
    inGit(["config", "extensions.worktreeConfig", "true"], ["config", "--worktree", name, value]),
  ];
  /** Leaves edits only in the autostash, as Ctrl-C does while a hook of the merge runs. */
  const killedMerge = Effect.fnUntraced(function* ({ repo, root }: Checkout) {
    yield* git(root, ["checkout", "-b", "topic"]);
    yield* git(root, [...author, "commit", "--allow-empty", "-m", "topic"]);
    yield* git(root, ["checkout", "feature"]);
    yield* writeTextFile(root, "src/a.ts", "only copy\n");
    const hook = ".git/hooks/pre-merge-commit";
    yield* writeTextFile(repo, hook, "#!/bin/sh\nkill -9 $PPID\n");
    yield* Effect.promise(() => NodeFSP.chmod(NodePath.join(repo, hook), 0o755));
    const merge = ["merge", "--autostash", "--no-ff", "-m", "merge", "topic"];
    assert.isTrue(Exit.isFailure(yield* Effect.exit(git(root, [...author, ...merge]))));
    assert.equal(yield* git(root, ["status", "--porcelain"]), "");
    assert.equal(yield* git(root, ["show", "MERGE_AUTOSTASH:src/a.ts"]), "only copy");
  });
  const refBackends = gitHasReftable ? (["files", "a table"] as const) : (["files"] as const);
  type Arrange = (
    checkout: Checkout,
  ) => Effect.Effect<
    void,
    GitCommandError | PlatformError,
    FileSystem.FileSystem | Path.Path | GitVcsDriver.GitVcsDriver
  >;
  const PRIVATE_DATA: ReadonlyArray<readonly [string, Arrange]> = [
    ...(isWindowsHost ? [] : [["has an unfinished merge", killedMerge] as const]),
    [
      "has an unfinished rebase",
      stoppedGit("rebase", "--force-rebase", "--exec", "exit 1", "HEAD~1"),
    ],
    ["has an unfinished cherry-pick", stoppedGit("cherry-pick", "HEAD")],
    ["has an unfinished revert", inGit(["revert", "--no-commit", "HEAD"])],
    ["has an unfinished bisect", inGit(["bisect", "start"])],
    [only("refs/worktree/review"), inGit(["update-ref", "refs/worktree/review", "HEAD"])],
    [only("logs/refs/worktree/review"), inMetadata("logs/refs/worktree/review")],
    [only("lint-staged/1/unstaged.patch"), inMetadata("lint-staged/1/unstaged.patch")],
    [only("NOTES_MERGE_REF"), inGit(["update-ref", "NOTES_MERGE_REF", "HEAD"])],
    ...["notes.txt", "sharedindex.backup", "fsmonitor--daemon.old", "reftable/notes.txt"].map(
      (name) => [only(name), inMetadata(name)] as const,
    ),
    ownSetting("user.nickname", "tester"),
    ownSetting("user.email", "work@example.test"),
    ownSetting("remote.private.url", "https://example.test/private.git"),
  ];
  it.effect.each(
    PRIVATE_DATA.flatMap(([reason, arrange]) =>
      refBackends.map((refs) => [reason, refs, arrange] as const),
    ),
  )("refuses a checkout that %s (refs in %s)", ([reason, refs, arrange]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ reftable: refs === "a table" });
      yield* arrange(checkout);
      const before = yield* Effect.promise(() => stateOf(checkout));

      const failure = failureOf(yield* Effect.exit(prepare(checkout)));

      assert.deepInclude(failure, { reason, refused: true, restored: true });
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), before);
    }),
  );

  it.effect.each(refBackends)(
    "removes a checkout with what finished operations and CodeShip left in its Git data (refs in %s)",
    (refs) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout({ reftable: refs === "a table" });
        const { repo, root, metadata } = checkout;
        // Git copies the settings of the main checkout to each new worktree.
        yield* git(repo, ["config", "extensions.worktreeConfig", "true"]);
        for (const cwd of [repo, root])
          yield* git(cwd, ["config", "--worktree", "user.nickname", "tester"]);
        yield* git(root, ["sparse-checkout", "set", "--no-cone", "/*"]);
        yield* stoppedGit("cherry-pick", "HEAD")(checkout);
        yield* git(root, ["cherry-pick", "--skip"]);
        yield* git(root, ["bisect", "start"]);
        yield* git(root, ["bisect", "bad"]);
        yield* git(root, ["bisect", "reset"]);
        for (const name of [
          "AUTO_MERGE",
          "COMMIT_EDITMSG",
          "FETCH_HEAD",
          "MERGE_MSG",
          "MERGE_RR",
          "ORIG_HEAD",
          "REBASE_HEAD",
          "backup-source",
          "landing.lock",
          "t3-idle-install-v1/dependencies.tar.gz",
          "t3-setup-proof-v1",
          "upstream-sync.json",
        ])
          yield* writeTextFile(metadata, name, "leftover\n");
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(metadata, "lint-staged")));

        const removal = yield* prepare(checkout);

        assert.isNull(yield* removal.remove);
        assert.isFalse(yield* exists(root));
        assert.isFalse(yield* exists(metadata));
      }),
  );

  /** Git sets the times of the shared part of a split index on every read. */
  const splitIndexes = Effect.fnUntraced(function* ({ root, library }: Checkout) {
    const shared: string[] = [];
    for (const cwd of [root, library]) {
      yield* git(cwd, ["update-index", "--split-index"]);
      const admin = yield* git(cwd, ["rev-parse", "--absolute-git-dir"]);
      const names = yield* Effect.promise(() => NodeFSP.readdir(admin));
      shared.push(
        NodePath.join(
          admin,
          names.find((name) => name.startsWith("sharedindex."))!,
        ),
      );
    }
    return shared;
  });

  it.effect.each(["linked", "embedded"] as const)(
    "removes a checkout with split indexes (%s submodule)",
    (submodule) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout({ submodule });
        yield* splitIndexes(checkout);
        const removal = yield* prepare(checkout);
        for (const cwd of [checkout.root, checkout.library]) yield* git(cwd, ["ls-files"]);

        assert.isNull(yield* removal.remove);
        assert.isFalse(yield* exists(checkout.root));
      }).pipe(withGitFileProtocol),
  );

  it.effect("keeps a checkout when another file takes the place of its shared index", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ submodule: "embedded" });
      for (const shared of yield* splitIndexes(checkout)) {
        const removal = yield* prepare(checkout);
        yield* Effect.promise(async () => {
          await NodeFSP.copyFile(shared, `${checkout.parent}/copy`);
          await NodeFSP.rename(`${checkout.parent}/copy`, shared);
        });

        const failure = failureOf(yield* Effect.exit(removal.remove));

        assert.isTrue(failure.restored);
        assert.include(failure.reason, NodePath.basename(shared));
      }
    }).pipe(withGitFileProtocol),
  );

  it.effect("keeps a checkout when a shared index changes without changing size", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ submodule: "embedded" });
      const [shared] = yield* splitIndexes(checkout);
      const removal = yield* prepare(checkout);
      yield* Effect.promise(async () => {
        const content = await NodeFSP.readFile(shared!);
        content[12] = content[12]! ^ 1;
        await NodeFSP.writeFile(shared!, content);
      });
      const failure = failureOf(yield* Effect.exit(removal.remove));
      assert.isTrue(failure.restored);
      assert.include(failure.reason, NodePath.basename(shared!));
      assert.isTrue(yield* exists(shared!));
    }).pipe(withGitFileProtocol),
  );

  const [one, two] = ["https://one.example.test/r.git", "https://two.example.test/r.git"] as const;
  it.effect.each([
    ["control: the same order", [one, two], null],
    ["the opposite order", [two, one], "remote.private.url"],
    ["fewer values", [one], "remote.private.url"],
    ["an extra repeat", [one, two, two], "remote.private.url"],
  ] as const)(
    "compares repeated worktree settings with the main checkout (%s)",
    ([, own, refused]) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const { repo, root } = checkout;
        yield* git(repo, ["config", "extensions.worktreeConfig", "true"]);
        for (const [cwd, urls] of [
          [repo, [one, two]],
          [root, own],
        ] as const)
          for (const url of urls)
            yield* git(cwd, ["config", "--worktree", "--add", "remote.private.url", url]);
        const exit = yield* Effect.exit(prepare(checkout));
        if (refused === null) assert.isTrue(Exit.isSuccess(exit));
        else assert.include(failureOf(exit).reason, `only this checkout holds (${refused})`);
      }),
  );

  const cutRemoval = Effect.fn("test.cutRemoval")(function* (
    checkout: Checkout,
    dies: { readonly afterRename?: string; readonly beforeUnlink?: string },
  ) {
    const reached = Promise.withResolvers<void>();
    let dead = false;
    const stepOrDie = (last: boolean) => {
      dead ||= last;
      if (!dead) return;
      reached.resolve();
      return new Promise<never>(() => {});
    };
    const removal = yield* prepare(checkout, {
      beforeRename: () => stepOrDie(false),
      afterRename: (from) => stepOrDie(from === dies.afterRename),
      beforeUnlink: (target) =>
        stepOrDie(dies.beforeUnlink !== undefined && target.includes(dies.beforeUnlink)),
    });
    const before = yield* Effect.promise(() => stateOf(checkout));
    yield* Effect.forkDetach(removal.remove);
    yield* Effect.promise(() => reached.promise);
    return { ...removal.aside, before };
  });

  it.effect.each(["metadata", "root"] as const)(
    "puts everything back after the server died right after it moved the %s folder",
    (folder) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const { before } = yield* cutRemoval(checkout, { afterRename: checkout[folder] });
        assert.isFalse(yield* exists(checkout.metadata));

        assert.deepEqual(yield* recoverRemovals(checkout.records), []);

        assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), before);
        assert.deepEqual(yield* leftOf(checkout), []);
        yield* git(checkout.root, ["status"]);
      }),
  );

  it.effect("deletes the installed packages that a dead server left", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const stranger = `${checkout.root}.t3-removed-installs-0a1b2c3d`;
      yield* writeTextFile(stranger, "notes.txt", "only copy\n");
      yield* cutRemoval(checkout, { beforeUnlink: ".t3-removed-installs-" });

      assert.deepEqual(yield* recoverRemovals(checkout.records), []);

      assert.deepEqual(yield* leftOf(checkout), [NodePath.basename(stranger)]);
      assert.deepEqual(yield* namesIn(stranger), ["notes.txt"]);
    }),
  );

  it.effect("keeps what somebody put beside the installed packages as it is", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* cutRemoval(checkout, { beforeUnlink: ".t3-removed-installs-" });
      const installs = NodePath.join(checkout.parent, (yield* leftOf(checkout))[0]!);
      yield* writeTextFile(installs, "notes.txt", "only copy\n");
      yield* writeTextFile(installs, "drafts/plan.txt", "only copy\n");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(installs, "drafts/empty"));
        await NodeFSP.chmod(NodePath.join(installs, "drafts"), 0o555);
      });
      const theirs = Effect.promise(async () =>
        Object.entries(await listTree(installs)).filter(([name]) => !name.startsWith("t3-")),
      );
      const before = yield* theirs;

      const left = yield* recoverRemovals(checkout.records);

      assert.deepEqual(
        left.map(({ whole, places }) => ({ whole, places })),
        [{ whole: false, places: [installs] }],
      );
      assert.deepEqual(yield* theirs, before);
      assert.isFalse(yield* exists(NodePath.join(installs, "t3-removed-packages")));
      yield* Effect.promise(() => NodeFSP.chmod(NodePath.join(installs, "drafts"), 0o755));
    }),
  );

  // Some file systems give the new folder the inode of the deleted one.
  it.effect("keeps a new folder that has the name of the deleted packages", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* cutRemoval(checkout, { beforeUnlink: ".t3-removed-installs-" });
      const installs = NodePath.join(checkout.parent, (yield* leftOf(checkout))[0]!);
      yield* Effect.promise(async () => {
        await NodeFSP.rm(installs, { recursive: true });
        await NodeFSP.mkdir(installs);
        await NodeFSP.writeFile(NodePath.join(installs, "notes.txt"), "only copy\n");
      });

      const left = yield* recoverRemovals(checkout.records);

      assert.equal(yield* readText(NodePath.join(installs, "notes.txt")), "only copy\n");
      assert.deepEqual(
        left.map(({ places }) => places),
        [[installs]],
      );
    }),
  );

  it.effect.each(["folder", "link"] as const)(
    "deletes nothing in a %s that took the place of the installed packages",
    (kind) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        yield* cutRemoval(checkout, { beforeUnlink: ".t3-removed-installs-" });
        const installs = NodePath.join(checkout.parent, (yield* leftOf(checkout))[0]!);
        const elsewhere = NodePath.join(checkout.parent, "elsewhere");
        yield* writeTextFile(elsewhere, "0/dep/index.js", "only copy\n");
        yield* Effect.promise(async () => {
          await NodeFSP.rename(installs, NodePath.join(checkout.parent, "moved"));
          if (kind === "link") await NodeFSP.symlink(elsewhere, installs, "junction");
          else await NodeFSP.rename(elsewhere, installs);
        });

        const left = yield* recoverRemovals(checkout.records);

        assert.deepEqual(
          left.map(({ whole, places }) => ({ whole, places })),
          [{ whole: false, places: [installs] }],
        );
        assert.equal(yield* readText(NodePath.join(installs, "0/dep/index.js")), "only copy\n");
      }),
  );

  it.effect.each(["file", "folder", "link"] as const)(
    "keeps a %s that took the name of the packages folder",
    (kind) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        yield* cutRemoval(checkout, { beforeUnlink: ".t3-removed-installs-" });
        const installs = NodePath.join(checkout.parent, (yield* leftOf(checkout))[0]!);
        const packages = NodePath.join(installs, "t3-removed-packages");
        const elsewhere = NodePath.join(checkout.parent, "elsewhere");
        yield* writeTextFile(elsewhere, "0/dep/index.js", "only copy\n");
        yield* Effect.promise(async () => {
          await NodeFSP.rm(packages, { recursive: true });
          if (kind === "file") await NodeFSP.writeFile(packages, "only copy\n");
          else if (kind === "link") await NodeFSP.symlink(elsewhere, packages, "junction");
          else await NodeFSP.rename(elsewhere, packages);
        });
        const expected = yield* Effect.promise(() => listTree(installs));

        const left = yield* recoverRemovals(checkout.records);

        assert.deepEqual(
          left.map(({ places }) => places),
          [[installs]],
        );
        assert.deepEqual(yield* Effect.promise(() => listTree(installs)), expected);
        if (kind === "link")
          assert.equal(yield* readText(NodePath.join(elsewhere, "0/dep/index.js")), "only copy\n");
      }),
  );

  it.effect(
    "reports a checkout that a dead server left half deleted until somebody removes it",
    () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const aside = yield* cutRemoval(checkout, { beforeUnlink: deepest });
        const places = [aside.metadata, aside.checkout];
        const expected = [{ worktreePath: checkout.root, whole: false, places, reason: LEFTOVERS }];

        assert.deepEqual(yield* recoverRemovals(checkout.records), expected);
        assert.deepEqual(yield* recoverRemovals(checkout.records), expected);

        assert.include(yield* namesIn(aside.checkout), "src/a.ts");
        yield* Effect.promise(async () => {
          for (const place of places) await NodeFSP.rm(place, { recursive: true });
        });
        assert.deepEqual(yield* recoverRemovals(checkout.records), []);
        assert.deepEqual(yield* leftOf(checkout), []);
      }),
  );

  it.effect.each(["nothing", "an empty mount point"] as const)(
    "waits for the disk of a checkout that a dead server left aside when it leaves %s",
    (place) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const { before } = yield* cutRemoval(checkout, { afterRename: checkout.root });
        const unplugged = `${checkout.parent}-unplugged`;
        yield* Effect.promise(async () => {
          await NodeFSP.rename(checkout.parent, unplugged);
          if (place !== "nothing") await NodeFSP.mkdir(checkout.parent);
        });

        const [left] = yield* recoverRemovals(checkout.records);

        yield* Effect.promise(async () => {
          if (place !== "nothing") await NodeFSP.rmdir(checkout.parent);
          await NodeFSP.rename(unplugged, checkout.parent);
        });
        assert.deepInclude(left, { worktreePath: checkout.root, whole: true });
        assert.deepEqual(yield* recoverRemovals(checkout.records), []);
        assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), before);
      }),
  );

  it.effect("moves a checkout back when its disk returns during the check", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const { before, checkout: aside } = yield* cutRemoval(checkout, {
        afterRename: checkout.root,
      });
      const unplugged = `${checkout.parent}-unplugged`;
      yield* Effect.promise(() => NodeFSP.rename(checkout.parent, unplugged));
      const files: typeof NodeFSP = NodeModule.createRequire(import.meta.url)("node:fs/promises");
      const { lstat } = files;
      const plugIn = async (error: unknown) => {
        await NodeFSP.rename(unplugged, checkout.parent);
        throw error;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          files.lstat = ((target: string, options?: { readonly bigint: true }) => {
            const found = lstat(target, options);
            return target === aside ? found.catch(plugIn) : found;
          }) as typeof lstat;
          NodeModule.syncBuiltinESMExports();
        }),
        () =>
          Effect.sync(() => {
            files.lstat = lstat;
            NodeModule.syncBuiltinESMExports();
          }),
      );

      assert.deepEqual(yield* recoverRemovals(checkout.records), []);

      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), before);
      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  it.effect("waits for the disk of the packages that a dead server left", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* cutRemoval(checkout, { beforeUnlink: ".t3-removed-installs-" });
      const unplugged = `${checkout.parent}-unplugged`;
      yield* Effect.promise(async () => {
        await NodeFSP.rename(checkout.parent, unplugged);
        await NodeFSP.mkdir(checkout.parent);
      });

      const [left] = yield* recoverRemovals(checkout.records);

      yield* Effect.promise(async () => {
        await NodeFSP.rmdir(checkout.parent);
        await NodeFSP.rename(unplugged, checkout.parent);
      });
      assert.deepInclude(left, { worktreePath: checkout.root, whole: false });
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  it.effect("reports a record it cannot read and recovers the others", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      yield* cutRemoval(checkout, { afterRename: checkout.root });
      yield* writeTextFile(checkout.records, "0-broken.json", "{");

      const left = yield* recoverRemovals(checkout.records);

      const file = NodePath.join(checkout.records, "0-broken.json");
      assert.lengthOf(left, 1);
      assert.deepInclude(left[0], { worktreePath: null, whole: true, places: [file] });
      assert.include(left[0]!.reason, "Could not read the record of a removal");
      assert.isTrue(yield* exists(checkout.root));
      assert.isTrue(yield* exists(file));
    }),
  );

  it.effect("leaves a file at the metadata's place when another took the moved one's name", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const aside = yield* cutRemoval(checkout, { afterRename: checkout.metadata });
      yield* Effect.promise(async () => {
        await NodeFSP.rm(aside.metadata, { recursive: true });
        await NodeFSP.writeFile(aside.metadata, "replacement\n");
        await NodeFSP.mkdir(NodePath.dirname(checkout.metadata), { recursive: true });
        await NodeFSP.writeFile(checkout.metadata, "only copy\n");
      });

      const [left] = yield* recoverRemovals(checkout.records);

      assert.equal(yield* readText(checkout.metadata), "only copy\n");
      assert.equal(yield* readText(aside.metadata), "replacement\n");
      assert.include(left?.reason, `'${aside.metadata}' is not the folder that was moved`);
    }),
  );

  it.effect("reports a folder that took the name of the moved checkout", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const aside = yield* cutRemoval(checkout, { afterRename: checkout.root });
      const original = `${checkout.root}-original`;
      yield* Effect.promise(async () => {
        await NodeFSP.rename(aside.checkout, original);
        await NodeFSP.mkdir(aside.checkout);
        await NodeFSP.writeFile(NodePath.join(aside.checkout, "notes"), "only copy\n");
      });

      const [left] = yield* recoverRemovals(checkout.records);

      assert.deepInclude(left, { worktreePath: checkout.root, whole: true });
      assert.include(left!.reason, `'${aside.checkout}' is not the folder that was moved`);
      assert.deepEqual(yield* namesIn(aside.checkout), ["notes"]);
      assert.isFalse(yield* exists(checkout.root));
      assert.isFalse(yield* exists(checkout.metadata));

      yield* Effect.promise(async () => {
        await NodeFSP.rm(aside.checkout, { recursive: true });
        await NodeFSP.rename(original, aside.checkout);
      });
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), aside.before);
    }),
  );

  it.effect.each(["metadata", "checkout"] as const)(
    "moves nothing back and keeps its record while the %s is at neither of its places",
    (missing) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const aside = yield* cutRemoval(checkout, { afterRename: checkout.root });
        const elsewhere = NodePath.join(checkout.parent, "elsewhere");
        yield* Effect.promise(() => NodeFSP.rename(aside[missing], elsewhere));
        // Git gives the free place of the metadata to this one, and the clone has a Git folder.
        const other = NodePath.join(yield* makeTmpDir("deletion-other-"), "feature");
        yield* git(checkout.repo, ["worktree", "add", "-b", "other", other]);
        if (missing === "checkout")
          yield* git(checkout.repo, ["clone", checkout.repo, checkout.root]);
        const left = yield* leftOf(checkout);

        const [reported] = yield* recoverRemovals(checkout.records);

        const from = missing === "metadata" ? checkout.metadata : checkout.root;
        assert.deepInclude(reported, { worktreePath: checkout.root, whole: true });
        assert.include(reported?.reason, `the folder from '${from}' is neither there nor at`);
        assert.deepEqual(yield* leftOf(checkout), left);

        yield* git(checkout.repo, ["worktree", "remove", other]);
        yield* Effect.promise(async () => {
          if (missing === "checkout") await NodeFSP.rm(checkout.root, { recursive: true });
          await NodeFSP.rename(elsewhere, aside[missing]);
        });
        assert.deepEqual(yield* recoverRemovals(checkout.records), []);
        assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), aside.before);
      }),
  );

  it.effect("does not replace an empty folder that took the place of the checkout", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const { before } = yield* cutRemoval(checkout, { afterRename: checkout.root });
      yield* Effect.promise(() => NodeFSP.mkdir(checkout.root));

      const [left] = yield* recoverRemovals(checkout.records);

      assert.deepInclude(left, { worktreePath: checkout.root, whole: true });
      assert.deepEqual(yield* namesIn(checkout.root), []);
      yield* Effect.promise(() => NodeFSP.rmdir(checkout.root));
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), before);
    }),
  );

  it.effect("moves back a folder that replaced the checkout before the removal began", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const removal = yield* prepare(checkout);
      yield* Effect.promise(async () => {
        await NodeFSP.cp(checkout.root, `${checkout.root}-copy`, {
          recursive: true,
          verbatimSymlinks: true,
        });
        await NodeFSP.rename(checkout.root, `${checkout.root}-original`);
        await NodeFSP.rename(`${checkout.root}-copy`, checkout.root);
      });
      const before = yield* Effect.promise(() => stateOf(checkout));

      const failure = failureOf(yield* Effect.exit(removal.remove));

      assert.isTrue(failure.restored);
      assert.deepEqual(yield* Effect.promise(() => stateOf(checkout)), before);
      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  it.effect("only moves back what a dead server left when it must not delete", () =>
    Effect.gen(function* () {
      const stopped = yield* makeCheckout();
      const { before } = yield* cutRemoval(stopped, { afterRename: stopped.root });
      const deleting = yield* makeCheckout();
      yield* cutRemoval(deleting, { beforeUnlink: ".t3-removed-installs-" });
      const left = yield* leftOf(deleting);

      yield* undoStoppedRemovals(stopped.records);
      yield* undoStoppedRemovals(deleting.records);

      assert.deepEqual(yield* Effect.promise(() => stateOf(stopped)), before);
      assert.deepEqual(yield* leftOf(deleting), left);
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

      const [left] = yield* recoverRemovals(checkout.records);
      assert.deepInclude(left, { worktreePath: checkout.root, whole: true });
      assert.deepEqual(yield* namesIn(checkout.root), [".env"]);

      yield* Effect.promise(() => NodeFSP.rm(checkout.root, { recursive: true }));
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.deepEqual(yield* namesIn(checkout.root), Object.keys(before));
      assert.deepEqual(yield* leftOf(checkout), []);
    }),
  );

  it.effect("does not move a checkout back onto the branch of a newer one", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const newer = NodePath.join(yield* makeTmpDir("deletion-newer-"), "feature");
      const moved = Promise.withResolvers<void>();
      const added = Promise.withResolvers<void>();
      const removal = yield* prepare(checkout, {
        afterRename: async (from, to) => {
          if (from !== checkout.root) return;
          await NodeFSP.writeFile(NodePath.join(to, "late.txt"), "late\n");
          moved.resolve();
          await added.promise;
        },
      });

      const removing = yield* Effect.forkChild(removal.remove);
      yield* Effect.promise(() => moved.promise);
      // Git gives it the name of the metadata that the removal moved away.
      yield* git(checkout.repo, ["worktree", "add", "-b", "newer", newer]);
      added.resolve();
      const failure = failureOf(yield* Fiber.await(removing));

      assert.isFalse(failure.restored);
      assert.include(failure.reason, removal.aside.checkout);
      assert.include(failure.reason, removal.aside.metadata);
      assert.isFalse(yield* exists(checkout.root));
      assert.equal(yield* readText(NodePath.join(removal.aside.checkout, "late.txt")), "late\n");

      yield* git(checkout.repo, ["worktree", "remove", newer]);
      assert.deepEqual(yield* recoverRemovals(checkout.records), []);
      assert.equal(yield* git(checkout.root, ["branch", "--show-current"]), "feature");
      assert.equal(yield* git(checkout.root, ["status", "--short"]), "?? late.txt");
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
