// @effect-diagnostics nodeBuiltinImport:off -- These tests write to files between two steps of a removal, as another process would.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory, symlinksSupported } from "@t3tools/shared/testing/symlinks";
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
  deleteInspectedCheckout,
  DeletionFiles,
  inspectCheckout,
  isWorktreeDeletionError,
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
const isRebuildable = (relative: string) => /^(node_modules|\.t3)(\/|$)/.test(relative);

/** Every entry with its type, permissions and contents. */
const listTree = async (root: string) => {
  const tree: Record<string, string> = {};
  const visit = async (directory: string) => {
    for (const name of await NodeFSP.readdir(NodePath.join(root, directory))) {
      const relative = directory ? `${directory}/${name}` : name;
      const entry = NodePath.join(root, relative);
      const stat = await NodeFSP.lstat(entry);
      const mode = (stat.mode & 0o777).toString(8);
      if (stat.isSymbolicLink()) tree[relative] = `link ${await NodeFSP.readlink(entry)}`;
      else if (stat.isDirectory()) {
        tree[relative] = `folder ${mode}`;
        await visit(relative);
      } else tree[relative] = `file ${mode} ${await NodeFSP.readFile(entry, "utf8")}`;
    }
  };
  await visit("");
  return tree;
};
const treeOf = (root: string) => Effect.promise(() => listTree(root));
const withoutRebuildable = (tree: Record<string, string>) =>
  Object.fromEntries(Object.entries(tree).filter(([relative]) => !isRebuildable(relative)));
const exists = (target: string) =>
  Effect.promise(() =>
    NodeFSP.lstat(target).then(
      () => true,
      () => false,
    ),
  );

const makeCheckout = Effect.fn("test.makeCheckout")(function* (
  options: { readonly submodule?: boolean; readonly copies?: boolean } = {},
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
  const parent = yield* makeTmpDir("deletion-worktree-");
  const root = NodePath.join(parent, "feature");
  yield* git(repo, ["worktree", "add", "-b", "feature", root]);
  if (options.submodule) yield* git(root, ["submodule", "update", "--init"]);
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
  yield* writeTextFile(parent, "setup-proof", "proof\n");
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const target = {
    operation: "test.deletion",
    worktreePath: root,
    submodules: options.submodule ? [NodePath.join(root, "vendor/lib")] : [],
    backup: { root: backup, copies },
    setupProof: NodePath.join(parent, "setup-proof"),
    execute: driver.execute,
  };
  return { repo, parent, root, backup, target, before: yield* treeOf(root) };
});
type Checkout = Effect.Success<ReturnType<typeof makeCheckout>>;

interface Step {
  readonly action: "rename" | "unlink";
  /** The entry's own path in the checkout, also while the removal has it under another name. */
  readonly relative: string;
  /** Settles once a committed file and one that only the backup has are gone. */
  readonly bothGone: Promise<void>;
}

/** Runs `before` ahead of each rename and unlink the removal makes. */
const watchedFiles = (root: string, before: (step: Step) => Promise<void> | void) => {
  const names = new Map<string, string>();
  const gone = new Set<string>();
  const bothGone = Promise.withResolvers<void>();
  const relativeTo = (target: string) =>
    NodePath.relative(root, target).replaceAll(NodePath.sep, "/");
  const original = (target: string) => {
    for (const [aside, relative] of names)
      if (target === aside || target.startsWith(aside + NodePath.sep))
        return relative + target.slice(aside.length).replaceAll(NodePath.sep, "/");
    return relativeTo(target);
  };
  const files: typeof DeletionFiles.Service = {
    rename: async (from, to) => {
      const relative = relativeTo(String(from));
      await before({ action: "rename", relative, bothGone: bothGone.promise });
      await NodeFSP.rename(from, to);
      names.set(NodePath.normalize(String(to)), relative);
    },
    unlink: async (target) => {
      const relative = original(NodePath.normalize(String(target)));
      await before({ action: "unlink", relative, bothGone: bothGone.promise });
      await NodeFSP.unlink(target);
      if (!isRebuildable(relative)) gone.add(relative);
      if (someAreGone(gone)) bothGone.resolve();
    },
  };
  return { files, gone };
};

const isSaved = (relative: string) => Object.hasOwn(SAVED, relative);
/** Both kinds of file have to be put back from here on. */
const someAreGone = (gone: ReadonlySet<string>) =>
  [...gone].some(isSaved) && [...gone].some((relative) => !isSaved(relative));

const remove = (
  { root, target }: Checkout,
  before: (step: Step) => Promise<void> | void = () => undefined,
) =>
  Effect.gen(function* () {
    const checkout = yield* inspectCheckout(target);
    const { files, gone } = watchedFiles(root, before);
    const exit = yield* deleteInspectedCheckout(checkout, target).pipe(
      Effect.provideService(DeletionFiles, files),
      Effect.exit,
    );
    return { exit, gone };
  });

const failureOf = (exit: Exit.Exit<void, unknown>) => {
  const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
  if (failure?._tag !== "Some" || !isWorktreeDeletionError(failure.value))
    return assert.fail(`Expected a stopped removal, got ${String(exit)}`);
  return failure.value;
};

/** Git still knows the branch and commit, and sees no change but `status`. */
const assertUsable = Effect.fn("test.assertUsable")(function* (
  { repo, root }: Checkout,
  status: ReadonlyArray<string> = [],
) {
  assert.equal(yield* git(root, ["symbolic-ref", "HEAD"]), "refs/heads/feature");
  assert.equal(
    yield* git(root, ["rev-parse", "HEAD"]),
    yield* git(repo, ["rev-parse", "refs/heads/feature"]),
  );
  const found = yield* git(root, ["status", "--porcelain", "--untracked-files=all"]);
  assert.deepEqual(
    found
      .split("\n")
      .filter(Boolean)
      .map((line) => line.trim()),
    [...status],
  );
});

/** Setup and a later save both refuse a part of an install, and a result file without its record. */
const assertNoHalfSetup = Effect.fn("test.assertNoHalfSetup")(function* ({
  root,
  target,
}: Checkout) {
  assert.deepEqual(
    Object.keys(yield* treeOf(root)).filter(isRebuildable),
    (yield* exists(target.setupProof)) ? [".t3", ".t3/setup-done"] : [],
  );
});

it.layer(layerTest)("deleting an inspected checkout", (it) => {
  it.effect.each([
    ["linked backups", {}],
    ["independent backup copies", { copies: true }],
    ["a submodule", { submodule: true }],
  ] as const)("removes every listed entry and nothing else (%s)", ([, options]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(options);
      const { exit } = yield* remove(checkout);

      assert.isTrue(Exit.isSuccess(exit), String(exit));
      assert.isFalse(yield* exists(checkout.root));
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(checkout.parent)), ["backup"]);
      for (const [relative, contents] of Object.entries(SAVED))
        assert.equal(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(checkout.backup, relative), "utf8"),
          ),
          contents,
        );
      assert.equal(
        yield* git(checkout.repo, ["show", "refs/heads/feature:src/a.ts"]),
        COMMITTED["src/a.ts"].trim(),
      );
    }).pipe(withGitFileProtocol),
  );

  const edits: ReadonlyArray<{
    readonly name: string;
    /** The write happens right before the removal takes this entry, or right after. */
    readonly at: string;
    readonly after?: boolean;
    readonly write: (root: string) => Promise<unknown>;
    readonly written: Readonly<Record<string, string>>;
    readonly status: ReadonlyArray<string>;
    readonly changed?: string;
  }> = [
    {
      name: "a committed file is saved in place",
      at: "src/a.ts",
      write: (root) => NodeFSP.writeFile(NodePath.join(root, "src/a.ts"), "edited\n"),
      written: { "src/a.ts": "edited\n" },
      status: ["M src/a.ts"],
    },
    {
      name: "a committed file is replaced through a rename",
      at: "src/a.ts",
      write: async (root) => {
        await NodeFSP.writeFile(NodePath.join(root, "src/a.ts.tmp"), "replaced\n");
        await NodeFSP.rename(NodePath.join(root, "src/a.ts.tmp"), NodePath.join(root, "src/a.ts"));
      },
      written: { "src/a.ts": "replaced\n" },
      status: ["M src/a.ts"],
    },
    {
      name: "a committed file is written again while it is set aside",
      at: "src/a.ts",
      after: true,
      write: (root) => NodeFSP.writeFile(NodePath.join(root, "src/a.ts"), "written again\n"),
      written: { "src/a.ts": "written again\n" },
      status: ["M src/a.ts"],
      changed: "src",
    },
    {
      name: "a new file appears next to committed ones",
      at: "src/a.ts",
      write: (root) => NodeFSP.writeFile(NodePath.join(root, "src/new.ts"), "new\n"),
      written: { "src/new.ts": "new\n" },
      status: ["?? src/new.ts"],
      changed: "src",
    },
    {
      name: "a backed-up private file is replaced",
      at: ".env",
      write: async (root) => {
        await NodeFSP.writeFile(NodePath.join(root, ".env.tmp"), "TOKEN=2\n");
        await NodeFSP.rename(NodePath.join(root, ".env.tmp"), NodePath.join(root, ".env"));
      },
      written: { ".env": "TOKEN=2\n" },
      status: [],
    },
    {
      name: "a new private file appears",
      at: "notes/private/plan.txt",
      write: (root) => NodeFSP.writeFile(NodePath.join(root, "notes/private/late.txt"), "late\n"),
      written: { "notes/private/late.txt": "late\n" },
      status: [],
      changed: "notes/private",
    },
  ];
  for (const copies of [false, true])
    it.effect.each(edits.map((edit) => [edit.name, edit] as const))(
      `stops and puts everything back when %s (independent copies: ${copies})`,
      ([, edit]) =>
        Effect.gen(function* () {
          const checkout = yield* makeCheckout({ copies });
          let wrote = false;
          const write = async () => {
            wrote = true;
            await edit.write(checkout.root);
          };
          const { exit, gone } = yield* remove(checkout, async (step) => {
            if (step.relative !== edit.at) return;
            if (step.action === "rename") {
              await step.bothGone;
              if (!edit.after) await write();
            } else if (edit.after) await write();
          });

          assert.isTrue(wrote);
          assert.isTrue(someAreGone(gone));
          const failure = failureOf(exit);
          assert.deepInclude(failure, { changed: edit.changed ?? edit.at, restored: true });
          const tree = yield* treeOf(checkout.root);
          const mode = (0o666 & ~process.umask()).toString(8);
          assert.deepEqual(withoutRebuildable(tree), {
            ...withoutRebuildable(checkout.before),
            ...Object.fromEntries(
              Object.entries(edit.written).map(([relative, contents]) => [
                relative,
                `file ${mode} ${contents}`,
              ]),
            ),
          });
          yield* assertUsable(checkout, edit.status);
          yield* assertNoHalfSetup(checkout);
        }),
    );

  it.effect.each([
    [
      "a file changes and gets its old time back",
      "src/a.ts",
      async (root: string) => {
        const file = NodePath.join(root, "src/a.ts");
        const { atime, mtime } = await NodeFSP.stat(file);
        await NodeFSP.writeFile(file, COMMITTED["src/a.ts"].replace("1", "9"));
        await NodeFSP.utimes(file, atime, mtime);
      },
    ],
    [
      "a private file changes",
      ".env",
      (root: string) => NodeFSP.writeFile(NodePath.join(root, ".env"), "TOKEN=2\n"),
    ],
    [
      "a file appears in the install",
      "node_modules",
      (root: string) => NodeFSP.writeFile(NodePath.join(root, "node_modules/late.txt"), "late\n"),
    ],
    [
      "a file appears next to the install",
      "notes/late.txt",
      (root: string) => NodeFSP.writeFile(NodePath.join(root, "notes/late.txt"), "late\n"),
    ],
  ] as const)(
    "takes no kept file when, during the removal of the install, %s",
    ([, changed, write]) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        let expected: Record<string, string> = {};
        const { exit, gone } = yield* remove(checkout, async ({ action, relative }) => {
          if (action !== "rename" || relative !== "node_modules") return;
          await write(checkout.root);
          expected = await listTree(checkout.root);
        });

        assert.deepInclude(failureOf(exit), { changed, restored: true });
        assert.equal(gone.size, 0);
        const tree = yield* treeOf(checkout.root);
        assert.deepEqual(withoutRebuildable(tree), withoutRebuildable(expected));
        if (changed === "node_modules")
          assert.equal(tree["node_modules/late.txt"], expected["node_modules/late.txt"]);
      }),
  );

  it.effect("touches nothing when a file appeared since the inspection", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const inspected = yield* inspectCheckout(checkout.target);
      yield* writeTextFile(checkout.root, "node_modules/dep/late.js", "late\n");
      const expected = yield* treeOf(checkout.root);

      const exit = yield* Effect.exit(deleteInspectedCheckout(inspected, checkout.target));

      assert.deepInclude(failureOf(exit), { changed: "node_modules/dep/late.js", restored: true });
      assert.deepEqual(yield* treeOf(checkout.root), expected);
    }),
  );

  it.effect("ignores links another checkout adds to and removes from shared packages", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const shared = NodePath.join(checkout.root, "node_modules/dep/index.js");
      const elsewhere = NodePath.join(checkout.parent, "other-install.js");
      yield* Effect.promise(() => NodeFSP.link(shared, elsewhere));
      const inspected = yield* inspectCheckout(checkout.target);
      yield* Effect.promise(() => NodeFSP.link(shared, `${elsewhere}.second`));
      const { files } = watchedFiles(checkout.root, async ({ action, relative }) => {
        if (action === "rename" && relative === "node_modules") {
          await NodeFSP.unlink(elsewhere);
          await NodeFSP.unlink(`${elsewhere}.second`);
        }
      });

      yield* deleteInspectedCheckout(inspected, checkout.target).pipe(
        Effect.provideService(DeletionFiles, files),
      );

      assert.isFalse(yield* exists(checkout.root));
    }),
  );

  it.effect("deletes a file that has names in two folders", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const [first, last] = yield* Effect.promise(() =>
        NodeFSP.readdir(NodePath.join(checkout.root, "src")),
      );
      yield* Effect.promise(() =>
        NodeFSP.link(
          NodePath.join(checkout.root, "src", last!),
          NodePath.join(checkout.root, "docs/alias.ts"),
        ),
      );
      yield* git(checkout.root, ["add", "docs/alias.ts"]);
      const aliasRenamed = Promise.withResolvers<void>();

      const { exit } = yield* remove(checkout, async ({ action, relative }) => {
        if (action === "rename" && relative === `src/${first}`) await aliasRenamed.promise;
        if (action !== "unlink" || relative !== "docs/alias.ts") return;
        aliasRenamed.resolve();
        // The removal needs far fewer file operations to reach the other name.
        for (let operation = 0; operation < 200; operation++) await NodeFSP.lstat(checkout.root);
      });

      assert.deepEqual(exit, Exit.void);
    }),
  );

  it.effect("refuses a folder that was replaced by a link to its moved original", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const inspected = yield* inspectCheckout(checkout.target);
      const moved = NodePath.join(checkout.parent, "moved");
      yield* Effect.promise(() => NodeFSP.rename(NodePath.join(checkout.root, "src"), moved));
      yield* linkDirectory(moved, NodePath.join(checkout.root, "src"));

      const exit = yield* Effect.exit(deleteInspectedCheckout(inspected, checkout.target));

      assert.deepInclude(failureOf(exit), { changed: "src", restored: true });
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(moved)), ["a.ts", "b.ts"]);
    }),
  );

  it.effect("puts files back when one cannot be deleted", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout();
      const { exit, gone } = yield* remove(checkout, async (step) => {
        if (step.relative !== "src/a.ts") return;
        await step.bothGone;
        if (step.action === "unlink") throw Object.assign(new Error("busy"), { code: "EBUSY" });
      });

      assert.isTrue(someAreGone(gone));
      const failure = failureOf(exit);
      assert.isUndefined(failure.changed);
      assert.isTrue(failure.restored);
      assert.equal(failure.message, "the checkout could not be deleted");
      yield* assertNoHalfSetup(checkout);
      assert.deepEqual(
        withoutRebuildable(yield* treeOf(checkout.root)),
        withoutRebuildable(checkout.before),
      );
      yield* assertUsable(checkout);
    }),
  );

  it.effect.each(["node_modules/dep/index.js", "src/a.ts", ".git"])(
    "puts files back when it is interrupted while deleting %s",
    (stopAt) =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const inspected = yield* inspectCheckout(checkout.target);
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const { files } = watchedFiles(checkout.root, async (step) => {
          if (step.action !== "unlink" || step.relative !== stopAt) return;
          if (stopAt === "src/a.ts") await step.bothGone;
          reached.resolve();
          await resume.promise;
        });
        const removal = yield* deleteInspectedCheckout(inspected, checkout.target).pipe(
          Effect.provideService(DeletionFiles, files),
          Effect.forkChild,
        );
        yield* Effect.promise(() => reached.promise);
        const interruption = yield* Effect.forkChild(Fiber.interrupt(removal));
        yield* Effect.yieldNow;
        resume.resolve();
        yield* Fiber.join(interruption);

        assert.deepEqual(
          withoutRebuildable(yield* treeOf(checkout.root)),
          withoutRebuildable(checkout.before),
        );
        yield* assertUsable(checkout);
      }),
  );

  it.effect.each([
    [
      "a file in it is edited",
      "vendor/lib/src/lib.ts",
      "vendor/lib/src/lib.ts",
      (root: string) => NodeFSP.writeFile(NodePath.join(root, "vendor/lib/src/lib.ts"), "edited\n"),
      { "vendor/lib/src/lib.ts": "edited\n" },
    ],
    [
      "the repository around it is edited",
      "src/a.ts",
      "src/a.ts",
      (root: string) => NodeFSP.writeFile(NodePath.join(root, "src/a.ts"), "edited\n"),
      { "src/a.ts": "edited\n" },
    ],
  ] as const)("puts a submodule back when %s", ([, at, changed, write, written]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ submodule: true });
      const { exit } = yield* remove(checkout, async (step) => {
        if (step.action !== "rename" || step.relative !== at) return;
        await step.bothGone;
        await write(checkout.root);
      });

      assert.deepInclude(failureOf(exit), { changed, restored: true });
      const tree = yield* treeOf(checkout.root);
      for (const [relative, contents] of Object.entries(written)) {
        assert.include(tree[relative], contents);
        delete tree[relative];
        delete checkout.before[relative];
      }
      assert.deepEqual(withoutRebuildable(tree), withoutRebuildable(checkout.before));
      yield* git(NodePath.join(checkout.root, "vendor/lib"), ["rev-parse", "HEAD"]);
    }).pipe(withGitFileProtocol),
  );

  it.effect.each([
    ["the checkout", ""],
    ["a submodule", "vendor/lib"],
  ] as const)("keeps a commit made in %s while its files go", ([, directory]) =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout({ submodule: true });
      const inspected = yield* inspectCheckout(checkout.target);
      const committed = NodePath.join(checkout.root, directory);
      const author = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
      yield* git(committed, [...author, "commit", "--allow-empty", "-m", "late"]);
      const late = yield* git(committed, ["rev-parse", "HEAD"]);

      const exit = yield* Effect.exit(deleteInspectedCheckout(inspected, checkout.target));

      assert.deepInclude(failureOf(exit), {
        changed: directory ? `${directory}/.git` : ".git",
        restored: true,
      });
      assert.equal(yield* git(committed, ["rev-parse", "HEAD"]), late);
      assert.deepEqual(
        withoutRebuildable(yield* treeOf(checkout.root)),
        withoutRebuildable(checkout.before),
      );
    }).pipe(withGitFileProtocol),
  );
});

describe.runIf(isWindowsHost)("on Windows", () => {
  it.layer(layerTest)("a folder in use", (it) => {
    it.effect("deletes nothing while a process works in the checkout", () =>
      Effect.gen(function* () {
        const checkout = yield* makeCheckout();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const started = Promise.withResolvers<void>();
        const child = yield* spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "-e",
              "require('fs').writeFileSync(process.argv[1], ''); setInterval(() => {}, 1e3)",
            ].concat(NodePath.join(checkout.parent, "started")),
            { cwd: checkout.root },
          ),
        );
        yield* Effect.promise(async () => {
          const poll = async (): Promise<void> => {
            const names = await NodeFSP.readdir(checkout.parent);
            if (names.includes("started")) return started.resolve();
            setImmediate(() => void poll());
          };
          await poll();
          await started.promise;
        });

        const { exit } = yield* remove(checkout);
        yield* child.kill();

        const failure = failureOf(exit);
        assert.isUndefined(failure.changed);
        assert.isTrue(failure.restored);
        assert.deepEqual(yield* treeOf(checkout.root), checkout.before);
      }),
    );
  });
});
