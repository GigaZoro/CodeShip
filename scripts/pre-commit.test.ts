// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { assert, describe, expect, it, vi } from "vite-plus/test";
import { localVitePlusCommand } from "./check-changed-command.ts";

const HOOK = NodePath.resolve(import.meta.dirname, "../.vite-hooks/pre-commit");
const STAGED = "vp staged --no-stash";
const shQuote = (value: string) => `'${value.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
const [LOCAL_VP_COMMAND, LOCAL_VP_ARGS] = localVitePlusCommand([]);
const RUN_INSTALLED_VP = `#!/bin/sh\nexec ${[LOCAL_VP_COMMAND, ...LOCAL_VP_ARGS].map(shQuote).join(" ")} "$@"\n`;
const BUDGET_TEST = "apps/server/src/provider/AgentContextBudget.test.ts";
const RUN_BUDGET_TEST = `vp test run ${BUDGET_TEST}`;
const TOOL = "apps/server/src/mcp/toolkits/example.ts";
const GIT_APPLY_THREE_WAY = '*" apply "*" --3way "*';
const GIT_APPLY_PLAIN = '*" apply "*" --unidiff-zero /"*';
const GIT_HIDE = '*" restore --worktree "*';
const GIT_UNSTAGED_DIFF = '*" --raw -z --no-renames "*';

/**
 * Runs `use` in a new repository whose commits go through the real hook, which Git runs with its own
 * shell on every OS. `vp` is the script the hook finds as the checkout's install.
 */
function withHookedRepo<T>(
  vp: string,
  use: (repo: {
    readonly dir: string;
    readonly env: NodeJS.ProcessEnv;
    readonly git: (...args: ReadonlyArray<string>) => NodeChildProcess.SpawnSyncReturns<string>;
    readonly run: (...args: ReadonlyArray<string>) => string;
    readonly write: (file: string, text: string) => void;
  }) => T,
): T {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pre-commit-")),
  );
  try {
    const repo = NodePath.join(root, "repo");
    const hooks = NodePath.join(root, "hooks");
    NodeFS.mkdirSync(hooks);
    NodeFS.copyFileSync(HOOK, NodePath.join(hooks, "pre-commit"));
    NodeFS.chmodSync(NodePath.join(hooks, "pre-commit"), 0o755);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    const run = (...args: ReadonlyArray<string>) => {
      const result = git(...args);
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };
    const write = (file: string, text: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, file), text);
    };

    NodeFS.mkdirSync(repo);
    run("init", "-q");
    for (const [key, value] of [
      ["user.name", "Hook Test"],
      ["user.email", "hook-test@example.com"],
      ["commit.gpgsign", "false"],
      ["core.autocrlf", "false"],
      ["core.hooksPath", hooks.replaceAll("\\", "/")],
    ] as const) {
      run("config", key, value);
    }
    write("node_modules/.bin/vp", vp);
    NodeFS.chmodSync(NodePath.join(repo, "node_modules/.bin/vp"), 0o755);
    return use({ dir: repo, env, git, run, write });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Commits through the hook with a stand-in `vp` that logs its arguments. `staged` files are
 * staged; `unstaged` files then get edits left out of the index, after staging when in both.
 * `moved` files are renamed with `git mv` when staged, else moved and added with `--intent-to-add`.
 */
function commitThroughHook(input: {
  readonly staged: ReadonlyArray<string>;
  readonly unstaged?: ReadonlyArray<string>;
  readonly moved?: ReadonlyArray<{
    readonly from: string;
    readonly to: string;
    readonly staged: boolean;
  }>;
}) {
  const unstaged = input.unstaged ?? [];
  const moved = input.moved ?? [];
  return withHookedRepo('#!/bin/sh\necho "vp $*" >> .git/vp.log\n', ({ dir, git, run, write }) => {
    const files = [...new Set([...input.staged, ...unstaged, ...moved.map(({ from }) => from)])];
    for (const file of files) write(file, "base\n");
    run("add", "--", ...files);
    run("commit", "-q", "--no-verify", "-m", "base");
    const base = run("rev-parse", "HEAD");

    for (const file of input.staged) write(file, "staged\n");
    run("add", "--", ...input.staged);
    for (const file of unstaged) write(file, "unstaged\n");
    for (const { from, to, staged } of moved) {
      if (staged) {
        run("mv", from, to);
      } else {
        NodeFS.renameSync(NodePath.join(dir, from), NodePath.join(dir, to));
        run("add", "--intent-to-add", "--", to);
      }
    }
    const commit = git("commit", "-q", "-m", "change");

    const log = NodePath.join(dir, ".git/vp.log");
    return {
      committed: run("rev-parse", "HEAD") !== base,
      output: commit.stderr,
      commands: NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [],
    };
  });
}

interface InstalledVpCommit {
  readonly commit: NodeChildProcess.SpawnSyncReturns<string>;
  readonly dir: string;
  readonly intercepted: boolean;
  readonly run: (...args: ReadonlyArray<string>) => string;
}

/**
 * A git command lint-staged runs whose arguments match the shell pattern `args`, through a `git`
 * script the hook finds first on PATH, which a POSIX shell runs: `instead` runs in its place,
 * `before` ahead of it, or `after` once it ends, in the repository's folder `$repo`. `$PPID` is
 * lint-staged.
 */
type GitInterception = { readonly args: string } & (
  | { readonly instead: string }
  | { readonly before: string }
  | { readonly after: string }
);

/** Writes the repository's `git` script for `step`; returns the file it logs each matched command to. */
function interceptGit(dir: string, step: GitInterception): string {
  const interceptions = NodePath.join(dir, ".git/intercepted.log");
  const realGit = (process.env.PATH ?? "")
    .split(NodePath.delimiter)
    .map((bin) => NodePath.join(bin, "git"))
    .find((candidate) => NodeFS.existsSync(candidate));
  if (!realGit) throw new Error("git is not on PATH");
  const script = NodePath.join(dir, "node_modules/.bin/git");
  NodeFS.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `repo="${dir}"`,
      `case " $* " in ${step.args})`,
      `  echo "$*" >> "${interceptions}"`,
      "instead" in step
        ? `  ${step.instead}`
        : "before" in step
          ? `  ${step.before}; exec "${realGit}" "$@"`
          : `  "${realGit}" "$@"; code=$?; ${step.after}; exit $code`,
      "esac",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  NodeFS.chmodSync(script, 0o755);
  return interceptions;
}

const prependPath = (env: NodeJS.ProcessEnv, entry: string): NodeJS.ProcessEnv => {
  const pathKeys = Object.keys(env).filter((key) => /^path$/i.test(key));
  const key = pathKeys[0] ?? "PATH";
  const current = pathKeys.map((name) => env[name]).find(Boolean) ?? "";
  const next: NodeJS.ProcessEnv = { ...env };
  for (const name of pathKeys) delete next[name];
  next[key] = current ? `${entry}${NodePath.delimiter}${current}` : entry;
  return next;
};

/** Runs the installed `vp staged` with `args` in `dir`, where it finds `interceptGit`'s script as `git`. */
const runInstalledVpStaged = (
  dir: string,
  env: NodeJS.ProcessEnv,
  args: ReadonlyArray<string>,
): NodeChildProcess.SpawnSyncReturns<string> => {
  const [command, commandArgs] = localVitePlusCommand(["staged", ...args]);
  return NodeChildProcess.spawnSync(command, commandArgs, {
    cwd: dir,
    env: prependPath(env, NodePath.join(dir, "node_modules/.bin")),
    encoding: "utf8",
  });
};

/**
 * Environment for lint-staged in which it reads the output of each git command with an argument
 * containing `arg` in the chunks yielded by `chunks`, the source of a generator function given the
 * whole output and the command's number among those matched, from 0. The output fails to read with
 * whatever the generator throws.
 */
function reshapeGitOutput(dir: string, arg: string, chunks: string): NodeJS.ProcessEnv {
  const preload = NodePath.join(dir, ".git/reshape-git-output.cjs").replaceAll("\\", "/");
  NodeFS.writeFileSync(
    preload,
    [
      'const childProcess = require("node:child_process");',
      'const { Readable } = require("node:stream");',
      `const chunks = ${chunks};`,
      "const spawn = childProcess.spawn;",
      "let calls = 0;",
      "childProcess.spawn = function (command, args, ...rest) {",
      "  const child = spawn.call(this, command, args, ...rest);",
      `  if (Array.isArray(args) && args.some((value) => String(value).includes(${JSON.stringify(arg)}))) {`,
      "    const call = calls++;",
      "    const output = child.stdout;",
      // An object-mode stream hands each chunk over as it was yielded, without joining them.
      "    child.stdout = Readable.from((async function* () {",
      "      const read = [];",
      "      for await (const chunk of output) read.push(chunk);",
      "      yield* chunks(Buffer.concat(read), call);",
      "    })());",
      "  }",
      "  return child;",
      "};",
      'require("node:module").syncBuiltinESMExports();',
      "",
    ].join("\n"),
  );
  return { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload}"`.trim() };
}

/**
 * Commits through the hook and the installed `vp`: commits `base`, stages `staged`, then writes
 * `unstaged` and runs `beforeCommit`. The task writes `rewrite.text` to each staged file of
 * `rewrite.files`. `intercepted` says whether `interceptGit` met its command. `vpStaged` runs
 * `vp staged` with those arguments in place of the commit; `env` adds to the environment of either.
 */
function commitThroughInstalledVp<T>(
  input: {
    readonly base: Readonly<Record<string, string>>;
    readonly staged: Readonly<Record<string, string>>;
    readonly unstaged: Readonly<Record<string, string>>;
    readonly rewrite: { readonly files: ReadonlyArray<string>; readonly text: string };
    readonly beforeCommit?: (repo: Pick<InstalledVpCommit, "dir" | "run">) => void;
    readonly interceptGit?: GitInterception;
    readonly vpStaged?: ReadonlyArray<string>;
    readonly env?: (dir: string) => NodeJS.ProcessEnv;
  },
  use: (repo: InstalledVpCommit) => T,
): T {
  return withHookedRepo(RUN_INSTALLED_VP, ({ dir, env: repoEnv, run, write }) => {
    const env = { ...repoEnv, ...input.env?.(dir) };
    const writeAll = (files: Readonly<Record<string, string>>) => {
      for (const [file, text] of Object.entries(files)) write(file, text);
      return Object.keys(files);
    };
    write("vite.config.ts", 'export default { staged: { "*": "node format.cjs" } };\n');
    write(
      "format.cjs",
      `const fs = require("node:fs");\nconst rewrite = new Set(${JSON.stringify(input.rewrite.files)});\nfor (const file of process.argv.slice(2)) if (rewrite.has(require("node:path").relative(__dirname, file))) fs.writeFileSync(file, ${JSON.stringify(input.rewrite.text)});\n`,
    );
    run("add", "--", "vite.config.ts", "format.cjs", ...writeAll(input.base));
    run("commit", "-q", "--no-verify", "-m", "base");
    run("add", "--", ...writeAll(input.staged));
    writeAll(input.unstaged);
    input.beforeCommit?.({ dir, run });
    const interceptions = input.interceptGit && interceptGit(dir, input.interceptGit);
    const commit = input.vpStaged
      ? runInstalledVpStaged(dir, env, input.vpStaged)
      : NodeChildProcess.spawnSync("git", ["commit", "-q", "-m", "change"], {
          cwd: dir,
          env,
          encoding: "utf8",
        });
    NodeFS.rmSync(NodePath.join(dir, ".git/index.lock"), { force: true });
    return use({
      commit,
      dir,
      intercepted: !!interceptions && NodeFS.existsSync(interceptions),
      run,
    });
  });
}

/**
 * Two partly staged files, `notes.txt` and `other.txt`, whose staged and unstaged edits are on
 * different lines. The staged task rewrites `notes.txt` as `formatted` and leaves `other.txt` alone.
 */
const commitTwoPartlyStagedFiles = <T>(
  formatted: string,
  use: (repo: InstalledVpCommit) => T,
  options: {
    readonly interceptGit?: GitInterception;
    readonly vpStaged?: ReadonlyArray<string>;
  } = {},
): T =>
  commitThroughInstalledVp(
    {
      base: { "notes.txt": "base\n", "other.txt": "one\ntwo\nthree\n" },
      staged: { "notes.txt": "staged\n", "other.txt": "ONE\ntwo\nthree\n" },
      unstaged: { "notes.txt": "unstaged\n", "other.txt": "ONE\ntwo\nTHREE\n" },
      rewrite: { files: ["notes.txt"], text: formatted },
      ...options,
    },
    use,
  );

/** The patches lint-staged kept unstaged parts in, by path. */
const keptPatches = (dir: string): Readonly<Record<string, string>> => {
  const runs = NodePath.join(dir, ".git/lint-staged");
  if (!NodeFS.existsSync(runs)) return {};
  return Object.fromEntries(
    NodeFS.readdirSync(runs).flatMap((id) => {
      const patch = NodePath.join(runs, id, "unstaged.patch");
      return NodeFS.existsSync(patch) ? [[patch, NodeFS.readFileSync(patch, "utf8")]] : [];
    }),
  );
};

/** The result of a commit the hook let through after running `commands`. */
const committedAfter = (...commands: ReadonlyArray<string>) => ({
  committed: true,
  output: "",
  commands,
});

/** The JSON files the budget test compares its measurements with. */
const recordedBudgetFiles = [
  ...NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "..", BUDGET_TEST), "utf8").matchAll(
    /^import \w+ from "\.\/([^"]+\.json)"/gm,
  ),
].map(([, file]) => `${NodePath.posix.dirname(BUDGET_TEST)}/${file}`);

describe("pre-commit hook", () => {
  // vp staged appends the staged files to each command. A whole-repo check here (knip took about
  // 7 GB per pass) would run in every worktree committing at once, outside check:changed's shared
  // memory budget, so the hook stays on these file-scoped commands. Whole-repo checks belong in
  // check:changed.
  it("formats, lints and checks the doc lines of only the staged files", async () => {
    const config = await vi.importActual("../vite.config.ts");
    expect(config.default).toHaveProperty("staged", {
      "*": [
        "vp fmt --no-error-on-unmatched-pattern",
        "vp lint --no-error-on-unmatched-pattern",
        "node .github/scripts/doc-lines.cjs",
      ],
    });
  });

  // Every worktree of a clone shares refs/stash. lint-staged's backup stores an entry there and drops
  // it by index after the tasks, so another worktree committing meanwhile holds the stash's lock and
  // fails this commit, or moves the index and loses that worktree's backup.
  it("commits a partly staged file while another worktree holds the stash, and leaves the shared stash untouched", () => {
    withHookedRepo(RUN_INSTALLED_VP, ({ dir, git, run, write }) => {
      write("vite.config.ts", 'export default { staged: { "*": "node --version" } };\n');
      write("notes.txt", "base\n");
      run("add", "--", "vite.config.ts", "notes.txt");
      run("commit", "-q", "--no-verify", "-m", "base");
      write("notes.txt", "staged\n");
      run("add", "--", "notes.txt");
      const otherBackup = run("stash", "create");
      run("stash", "store", "-m", "lint-staged automatic backup (other)", otherBackup);
      NodeFS.writeFileSync(NodePath.join(dir, ".git/refs/stash.lock"), "");
      write("notes.txt", "unstaged\n");

      const commit = git("commit", "-q", "-m", "change");

      expect(commit.status, commit.stderr).toBe(0);
      expect(run("show", "HEAD:notes.txt")).toBe("staged");
      expect(NodeFS.readFileSync(NodePath.join(dir, "notes.txt"), "utf8")).toBe("unstaged\n");
      expect(run("stash", "list", "--format=%H")).toBe(otherBackup);
    });
  });

  // Without the backup nothing reverts a task's edit, so one that conflicts with the unstaged part of
  // a partly staged file fails the commit and leaves the file for the developer to resolve.
  it("keeps the unstaged part in a patch when a task's edit conflicts with it", () => {
    commitTwoPartlyStagedFiles("formatted\n", ({ commit, dir, run }) => {
      const patches = Object.values(keptPatches(dir));
      expect(commit.status).not.toBe(0);
      expect(patches).toEqual([expect.stringContaining("+unstaged")]);
      expect(run("status", "--porcelain", "--", "notes.txt")).toBe("UU notes.txt");
      expect(run("stash", "list")).toBe("");
    });
  });

  // lint-staged puts unstaged parts back with `git apply --3way` once a task's edit touches one, and
  // that apply stages every part it restores; patches/vite-plus@1.8.0.patch runs it on a copy of the
  // index and carries back only its conflicts.
  it.each([
    { edit: "conflicts with", formatted: "formatted\n", committed: "one\ntwo\nthree" },
    { edit: "matches", formatted: "unstaged\n", committed: "ONE\ntwo\nthree" },
  ])(
    "keeps another file's unstaged part out of the index when a task's edit $edit one",
    ({ formatted, committed }) => {
      commitTwoPartlyStagedFiles(formatted, ({ dir, run }) => {
        expect(run("show", ":other.txt")).toBe("ONE\ntwo\nthree");
        expect(run("show", "HEAD:other.txt")).toBe(committed);
        expect(NodeFS.readFileSync(NodePath.join(dir, "other.txt"), "utf8")).toBe(
          "ONE\ntwo\nTHREE\n",
        );
      });
    },
  );

  // Without its own index the restore's corrections are a second write that can fail, as when
  // another git process holds the index's lock, after the apply has staged the unstaged parts.
  it.skipIf(isWindowsHost).each([
    { edit: "conflicts with", formatted: "formatted\n" },
    { edit: "matches", formatted: "unstaged\n" },
  ])(
    "keeps another file's unstaged part out of the index when the index is locked after a task's edit $edit one",
    ({ formatted }) => {
      commitTwoPartlyStagedFiles(
        formatted,
        ({ intercepted, run }) => {
          expect(intercepted).toBe(true);
          expect(run("show", ":other.txt")).toBe("ONE\ntwo\nthree");
        },
        { interceptGit: { args: GIT_APPLY_THREE_WAY, after: ': > "$repo/.git/index.lock"' } },
      );
    },
  );

  // With no backup to revert to, lint-staged must not touch the working tree once it cannot keep the
  // unstaged parts, nor stage anything when it has no record of what the tasks changed. A signal
  // ends git without an exit code, which is no answer. lint-staged takes SIGINT as an order to skip
  // its tasks, so the commit must not go through unchecked.
  it.skipIf(isWindowsHost).each([
    {
      step: "writing the unstaged parts' patch fails",
      interceptGit: { args: '*" diff "*" --output "*', instead: "exit 1" },
    },
    {
      step: "hiding the unstaged parts fails",
      interceptGit: { args: GIT_HIDE, instead: "exit 1" },
    },
    {
      step: "a signal ends the check for a first commit",
      interceptGit: { args: '*" log -1 "*', instead: "kill -TERM $$" },
    },
    {
      step: "SIGINT reaches lint-staged while it hides the unstaged parts",
      interceptGit: { args: GIT_HIDE, before: "kill -INT $PPID" },
    },
    {
      step: "SIGINT reaches lint-staged while it takes the unstaged diff",
      interceptGit: { args: GIT_UNSTAGED_DIFF, before: "kill -INT $PPID" },
    },
  ])(
    "fails the commit and leaves the index and working tree as they were when $step",
    ({ interceptGit }) => {
      commitTwoPartlyStagedFiles(
        "unstaged\n",
        ({ commit, dir, intercepted, run }) => {
          const read = (file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
          expect(commit.status).not.toBe(0);
          expect(intercepted).toBe(true);
          expect([run("show", ":notes.txt"), run("show", ":other.txt")]).toEqual([
            "staged",
            "ONE\ntwo\nthree",
          ]);
          expect([read("notes.txt"), read("other.txt")]).toEqual([
            "unstaged\n",
            "ONE\ntwo\nTHREE\n",
          ]);
        },
        { interceptGit },
      );
    },
  );

  // Once the unstaged parts are hidden, a commit that fails before it puts them back says where they
  // are kept. A plain restore that a signal ended may have written part of the patch, so lint-staged
  // must not retry it with a three-way apply.
  it.skipIf(isWindowsHost).each([
    {
      failure: "hiding the unstaged parts fails",
      interceptGit: { args: GIT_HIDE, instead: "exit 1" },
    },
    {
      failure: "staging the task's edit fails",
      interceptGit: { args: '*" add -- "*', instead: "exit 1" },
    },
    {
      failure: "a signal ends the plain restore",
      interceptGit: { args: GIT_APPLY_PLAIN, instead: "kill -TERM $$" },
    },
    {
      failure: "a signal ends the three-way restore",
      interceptGit: { args: GIT_APPLY_THREE_WAY, instead: "kill -TERM $$" },
    },
  ])(
    "fails the commit, keeps the unstaged parts' patch and names it when $failure",
    ({ interceptGit }) => {
      commitTwoPartlyStagedFiles(
        "unstaged\n",
        ({ commit, dir, intercepted }) => {
          const patches = keptPatches(dir);
          expect(commit.status).not.toBe(0);
          expect(intercepted).toBe(true);
          expect(Object.values(patches)).toEqual([expect.stringContaining("+THREE")]);
          expect(`${commit.stdout}${commit.stderr}`).toContain(Object.keys(patches)[0]);
        },
        { interceptGit },
      );
    },
  );

  it.skipIf(isWindowsHost)(
    "prints a working recovery command when taking the unstaged diff fails",
    () => {
      commitTwoPartlyStagedFiles(
        "formatted\n",
        ({ commit, dir, intercepted, run }) => {
          expect(commit.status).not.toBe(0);
          expect(intercepted).toBe(true);
          const patches = keptPatches(dir);
          expect(Object.values(patches)).toEqual([expect.stringContaining("+THREE")]);
          const [patch] = Object.keys(patches);
          assert.isDefined(patch);
          expect(`${commit.stdout}${commit.stderr}`).toContain(
            `git apply --unidiff-zero ${shQuote(patch)}`,
          );
          run("apply", "--unidiff-zero", patch);
          expect(run("show", ":other.txt")).toBe("ONE\ntwo\nthree");
          expect(NodeFS.readFileSync(NodePath.join(dir, "other.txt"), "utf8")).toBe(
            "ONE\ntwo\nTHREE\n",
          );
        },
        { interceptGit: { args: GIT_UNSTAGED_DIFF, instead: "exit 1" } },
      );
    },
  );

  // lint-staged hands the three-way restore's conflicts to `git update-index` on its input. Past a
  // pipe's buffer, a git that dies before reading them all fails the rest of that write (EPIPE).
  it.skipIf(isWindowsHost)(
    "fails the commit, keeps the unstaged parts' patch and names it when a signal ends git before it reads every conflict",
    () => {
      // About 1 KB of conflict records a file, so 300 KB in all.
      const files = Array.from({ length: 300 }, (_, index) => `${"conflict-".repeat(22)}${index}`);
      const each = (text: string) => Object.fromEntries(files.map((file) => [file, text]));
      commitThroughInstalledVp(
        {
          base: each("base\n"),
          staged: each("staged\n"),
          unstaged: each("unstaged\n"),
          rewrite: { files, text: "formatted\n" },
          interceptGit: { args: '*" update-index -z --index-info "*', instead: "kill -TERM $$" },
        },
        ({ commit, dir, intercepted }) => {
          const patches = keptPatches(dir);
          expect(commit.status).not.toBe(0);
          expect(intercepted).toBe(true);
          expect(Object.values(patches)).toEqual([expect.stringContaining("+unstaged")]);
          expect(`${commit.stdout}${commit.stderr}`).toContain(Object.keys(patches)[0]);
        },
      );
    },
  );

  // A first commit has no backup to revert to, so the unstaged parts can come back only from their
  // patch, as with --no-stash. lint-staged takes SIGINT as a failed task.
  it.skipIf(isWindowsHost).each([
    { failure: "a task fails", task: "node -e process.exit(1)", whileHiding: ":" },
    {
      failure: "SIGINT reaches it while it hides the unstaged parts",
      task: "node --version",
      whileHiding: "kill -INT $PPID",
    },
  ])(
    "puts a partly staged file's unstaged part back before a first commit when $failure in vp staged with its backup",
    ({ task, whileHiding }) => {
      withHookedRepo(RUN_INSTALLED_VP, ({ dir, env, run, write }) => {
        write("vite.config.ts", `export default { staged: { "*": ${JSON.stringify(task)} } };\n`);
        write("notes.txt", "staged\n");
        run("add", "--", "vite.config.ts", "notes.txt");
        write("notes.txt", "unstaged\n");
        const interceptions = interceptGit(dir, { args: GIT_HIDE, before: whileHiding });

        const staged = runInstalledVpStaged(dir, env, []);

        expect(staged.status).not.toBe(0);
        expect(NodeFS.existsSync(interceptions)).toBe(true);
        expect(run("show", ":notes.txt")).toBe("staged");
        expect(NodeFS.readFileSync(NodePath.join(dir, "notes.txt"), "utf8")).toBe("unstaged\n");
      });
    },
  );

  // Without a backup only its stash would hide every unstaged edit for --hide-unstaged, so they are
  // hidden as a partly staged file's are, or putting them back from their patch writes them twice.
  it.skipIf(isWindowsHost).each([
    { outcome: "fails", task: "node -e process.exit(1)", status: 1 },
    { outcome: "passes", task: "node --version", status: 0 },
  ])(
    "puts the unstaged part back once before a first commit when a task $outcome in vp staged --hide-unstaged",
    ({ task, status }) => {
      withHookedRepo(RUN_INSTALLED_VP, ({ dir, env, run, write }) => {
        write("vite.config.ts", `export default { staged: { "*": ${JSON.stringify(task)} } };\n`);
        write("notes.txt", "staged\n");
        run("add", "--", "vite.config.ts", "notes.txt");
        write("notes.txt", "staged\nPRIVATE\n");

        const staged = runInstalledVpStaged(dir, env, ["--hide-unstaged"]);

        expect(staged.status, staged.stderr).toBe(status);
        expect(run("show", ":notes.txt")).toBe("staged");
        expect(NodeFS.readFileSync(NodePath.join(dir, "notes.txt"), "utf8")).toBe(
          "staged\nPRIVATE\n",
        );
      });
    },
  );

  it.each([
    { outcome: "passes", status: 0, task: "" },
    {
      outcome: "fails",
      status: 1,
      task: 'fs.writeFileSync("notes.txt", "modified"); process.exit(1);',
    },
  ])(
    "keeps staged and unstaged work when vp staged --hide-unstaged uses a backup and the task $outcome",
    ({ status, task }) => {
      withHookedRepo(RUN_INSTALLED_VP, ({ dir, env, run, write }) => {
        write("vite.config.ts", 'export default { staged: { "*": "node task.cjs" } };\n');
        write(
          "task.cjs",
          `const fs = require("node:fs");
const read = (file) => fs.readFileSync(file, "utf8");
fs.writeFileSync(".git/task-view", read("notes.txt") + read("new.txt") + read("other.txt"));
${task}\n`,
        );
        write("notes.txt", "base\n");
        write("other.txt", "base\n");
        run("add", "--", "vite.config.ts", "task.cjs", "notes.txt", "other.txt");
        run("commit", "-q", "--no-verify", "-m", "base");
        write("notes.txt", "staged\n");
        write("new.txt", "new\n");
        run("add", "--", "notes.txt", "new.txt");
        const index = run("write-tree");
        if (status !== 0)
          run("stash", "store", "-m", "existing", run("stash", "create", "existing"));
        const stashes = run("stash", "list", "--format=%H");
        write("other.txt", "PRIVATE\n");

        const staged = runInstalledVpStaged(dir, env, ["--hide-unstaged"]);

        expect(staged.status, staged.stderr).toBe(status);
        expect(NodeFS.readFileSync(NodePath.join(dir, ".git/task-view"), "utf8")).toBe(
          "staged\nnew\nbase\n",
        );
        expect(run("write-tree")).toBe(index);
        expect(run("diff", "--name-only")).toBe("other.txt");
        expect(NodeFS.readFileSync(NodePath.join(dir, "other.txt"), "utf8")).toBe("PRIVATE\n");
        expect(run("stash", "list", "--format=%H")).toBe(stashes);
      });
    },
  );

  // With --revert the backup puts back the whole original state, so the unstaged parts' patch must
  // not be applied as well, and the failure must not offer the backup the run then dropped.
  it.skipIf(isWindowsHost)(
    "reverts only through the backup, and offers no dropped backup, when a task's edit fails vp staged --fail-on-changes --revert",
    () => {
      commitTwoPartlyStagedFiles(
        "formatted\n",
        ({ commit, dir, intercepted, run }) => {
          const read = (file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
          expect(commit.status).not.toBe(0);
          expect(intercepted).toBe(false);
          expect(`${commit.stdout}${commit.stderr}`).not.toContain("git stash");
          expect(run("stash", "list")).toBe("");
          expect([run("show", ":notes.txt"), run("show", ":other.txt")]).toEqual([
            "staged",
            "ONE\ntwo\nthree",
          ]);
          expect([read("notes.txt"), read("other.txt")]).toEqual([
            "unstaged\n",
            "ONE\ntwo\nTHREE\n",
          ]);
        },
        {
          interceptGit: { args: GIT_APPLY_PLAIN, before: ":" },
          vpStaged: ["--fail-on-changes", "--revert"],
        },
      );
    },
  );

  // A failed `git stash drop` may still have dropped the backup, so only one still in the stash list
  // is offered, with a command that puts it back.
  it.skipIf(isWindowsHost).each([
    { drop: "fails after dropping the backup", step: { after: "exit 1" }, offered: false },
    { drop: "fails before dropping the backup", step: { instead: "exit 1" }, offered: true },
  ])(
    "offers the backup only while it is kept when its drop $drop in vp staged --fail-on-changes --revert",
    ({ step, offered }) => {
      commitTwoPartlyStagedFiles(
        "formatted\n",
        ({ commit, dir, intercepted, run }) => {
          const read = (file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
          const restore = /^\s*> (git (?:stash )?apply --index \S+)$/m.exec(
            `${commit.stdout}${commit.stderr}`,
          )?.[1];
          expect(commit.status).not.toBe(0);
          expect(intercepted).toBe(true);
          expect(restore).toBe(
            offered ? `git stash apply --index ${run("stash", "list", "--format=%H")}` : undefined,
          );
          if (!restore) return;
          run("restore", "--source=HEAD", "--staged", "--worktree", "--", ".");
          run(...restore.split(" ").slice(1));
          expect([run("show", ":notes.txt"), run("show", ":other.txt")]).toEqual([
            "staged",
            "ONE\ntwo\nthree",
          ]);
          expect([read("notes.txt"), read("other.txt")]).toEqual([
            "unstaged\n",
            "ONE\ntwo\nTHREE\n",
          ]);
        },
        {
          interceptGit: { args: '*" stash drop "*', ...step },
          vpStaged: ["--fail-on-changes", "--revert"],
        },
      );
    },
  );

  it.skipIf(isWindowsHost)(
    "leaves an unrelated edit made during the tasks out of the commit",
    () => {
      commitThroughInstalledVp(
        {
          base: { "notes.txt": "base\n", "other.txt": "base\n" },
          staged: { "notes.txt": "staged\n" },
          unstaged: {},
          rewrite: { files: ["notes.txt"], text: "formatted\n" },
          interceptGit: { args: GIT_UNSTAGED_DIFF, after: 'echo PRIVATE > "$repo/other.txt"' },
        },
        ({ commit, dir, intercepted, run }) => {
          expect(intercepted).toBe(true);
          expect(commit.status, commit.stderr).toBe(0);
          expect(run("show", "HEAD:notes.txt")).toBe("formatted");
          expect(run("show", "HEAD:other.txt")).toBe("base");
          expect(run("show", ":other.txt")).toBe("base");
          expect(NodeFS.readFileSync(NodePath.join(dir, "other.txt"), "utf8")).toBe("PRIVATE\n");
        },
      );
    },
  );

  // Git's output reaches lint-staged in chunks that split wherever the pipe does, so the unstaged diff
  // taken before the tasks and the one taken after them may split a character at different places.
  it("commits no unstaged edit of a file whose diff output splits a multibyte character", () => {
    const unstaged = "€uro\n";
    commitThroughInstalledVp(
      {
        base: { "notes.txt": "base\n", "zzz.md": "base\n" },
        staged: { "notes.txt": "staged\n" },
        unstaged: { "zzz.md": unstaged },
        rewrite: { files: [], text: "" },
        env: (dir) =>
          reshapeGitOutput(
            dir,
            "--no-renames",
            "function* (output, call) { if (call === 0) yield output; else for (const byte of output) yield Buffer.of(byte); }",
          ),
      },
      ({ commit, dir, run }) => {
        expect(commit.status, commit.stderr).toBe(0);
        expect([run("show", "HEAD:zzz.md"), run("show", ":zzz.md")]).toEqual(["base", "base"]);
        expect(NodeFS.readFileSync(NodePath.join(dir, "zzz.md"), "utf8")).toBe(unstaged);
      },
    );
  });

  // Output cut short by a failed read lists only some of the partly staged files, and the others'
  // unstaged parts would then meet the tasks.
  it("fails the commit and leaves a partly staged file alone when reading git's list of them fails part way", () => {
    commitThroughInstalledVp(
      {
        base: { "notes.txt": "base\n", "other.txt": "one\ntwo\nthree\n" },
        staged: { "notes.txt": "staged\n", "other.txt": "ONE\ntwo\nthree\n" },
        unstaged: { "notes.txt": "unstaged\n", "other.txt": "ONE\ntwo\nTHREE\n" },
        rewrite: { files: ["other.txt"], text: "formatted\n" },
        env: (dir) =>
          reshapeGitOutput(
            dir,
            "--untracked-files=no",
            'function* (output) { yield output.subarray(0, output.indexOf(0) + 1); throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); }',
          ),
      },
      ({ commit, dir, run }) => {
        expect(commit.status).not.toBe(0);
        expect(run("show", ":other.txt")).toBe("ONE\ntwo\nthree");
        expect(NodeFS.readFileSync(NodePath.join(dir, "other.txt"), "utf8")).toBe(
          "ONE\ntwo\nTHREE\n",
        );
      },
    );
  });

  // Node passes file names to Git and to tasks as text, so a name that is not UTF-8 reaches them as
  // the name of the file whose UTF-8 name decodes the same. Only Linux keeps such names.
  it.runIf(isLinuxHost).each(["staged", "unstaged"])(
    "rejects a non-UTF-8 %s name with a reason and leaves another file alone",
    (state) => {
      commitThroughInstalledVp(
        {
          base: { "notes.txt": "base\n", "a\uFFFD.txt": "base\n" },
          staged: { "notes.txt": "staged\n" },
          unstaged: { "a\uFFFD.txt": "PRIVATE\n" },
          rewrite: { files: ["a\uFFFD.txt"], text: "formatted\n" },
          beforeCommit: ({ dir, run }) => {
            const name = Buffer.concat([
              Buffer.from(`${dir}/a`),
              Buffer.of(0xff),
              Buffer.from(".txt"),
            ]);
            NodeFS.writeFileSync(name, "staged\n");
            // A glob's `?` stands for one byte, so it matches this name and not the UTF-8 one.
            run("add", "--", "a?.txt");
            if (state === "unstaged") {
              run("commit", "-q", "--no-verify", "-m", "track name", "--", "a?.txt");
              NodeFS.writeFileSync(name, "unstaged\n");
            }
          },
        },
        ({ commit, dir, run }) => {
          expect(commit.status).not.toBe(0);
          const output = `${commit.stdout}${commit.stderr}`;
          expect(output).toContain("file name that is not UTF-8");
          expect(output).not.toContain("at execGit");
          expect([run("show", "HEAD:a\uFFFD.txt"), run("show", ":a\uFFFD.txt")]).toEqual([
            "base",
            "base",
          ]);
          expect(NodeFS.readFileSync(NodePath.join(dir, "a\uFFFD.txt"), "utf8")).toBe("PRIVATE\n");
        },
      );
    },
  );

  // Restoring a tracked file deletes whatever stands in its way, and the patch of unstaged changes
  // records only that the file is gone, so hiding must not start.
  it.each([
    {
      obstruction: "a folder stands where Git tracks a partly staged file",
      base: { foo: "base\n" },
      staged: { foo: "staged\n" },
      obstruct: (dir: string) => {
        NodeFS.rmSync(NodePath.join(dir, "foo"));
        NodeFS.mkdirSync(NodePath.join(dir, "foo"));
        NodeFS.writeFileSync(NodePath.join(dir, "foo/untracked"), "keep\n");
      },
      kept: "foo/untracked",
      vpStaged: undefined,
    },
    {
      obstruction: "a file stands where Git tracks the folder of a partly staged file",
      base: { "dir/a.txt": "base\n" },
      staged: { "dir/a.txt": "staged\n" },
      obstruct: (dir: string) => {
        NodeFS.rmSync(NodePath.join(dir, "dir"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "dir"), "keep\n");
      },
      kept: "dir",
      vpStaged: undefined,
    },
    {
      obstruction:
        "a folder stands where Git tracks a file with vp staged --no-stash --hide-unstaged",
      base: { foo: "base\n", "notes.txt": "base\n" },
      staged: { "notes.txt": "staged\n" },
      obstruct: (dir: string) => {
        NodeFS.rmSync(NodePath.join(dir, "foo"));
        NodeFS.mkdirSync(NodePath.join(dir, "foo"));
        NodeFS.writeFileSync(NodePath.join(dir, "foo/untracked"), "keep\n");
      },
      kept: "foo/untracked",
      vpStaged: ["--no-stash", "--hide-unstaged"],
    },
  ])("fails the commit and keeps what is in the way when $obstruction", (input) => {
    commitThroughInstalledVp(
      {
        base: input.base,
        staged: input.staged,
        unstaged: {},
        rewrite: { files: [], text: "" },
        beforeCommit: ({ dir }) => input.obstruct(dir),
        ...(input.vpStaged ? { vpStaged: input.vpStaged } : {}),
      },
      ({ commit, dir }) => {
        expect(commit.status).not.toBe(0);
        expect(NodeFS.readFileSync(NodePath.join(dir, input.kept), "utf8")).toBe("keep\n");
        expect(`${commit.stdout}${commit.stderr}`).toContain(`"${input.kept.split("/")[0]}"`);
      },
    );
  });

  // A diff driver's textconv shows people a converted text; the patch that keeps the unstaged parts
  // must hold the file itself.
  it("keeps the unstaged part of a partly staged file whose diff driver converts it for display", () => {
    commitThroughInstalledVp(
      {
        base: {
          ".gitattributes": "notes.txt diff=summary\n",
          "notes.txt": "first\nsecond\n",
          "other.txt": "one\ntwo\n",
        },
        staged: { "notes.txt": "first\nsecond\nstaged\n", "other.txt": "ONE\ntwo\n" },
        unstaged: { "notes.txt": "first\nPRIVATE\nstaged\n", "other.txt": "ONE\nTWO\n" },
        rewrite: { files: [], text: "" },
        beforeCommit: ({ run }) => run("config", "diff.summary.textconv", "head -n 1"),
      },
      ({ commit, dir, run }) => {
        const read = (file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
        expect(commit.status, commit.stderr).toBe(0);
        expect(run("show", "HEAD:notes.txt")).toBe("first\nsecond\nstaged");
        expect([read("notes.txt"), read("other.txt")]).toEqual([
          "first\nPRIVATE\nstaged\n",
          "ONE\nTWO\n",
        ]);
      },
    );
  });

  // `git status` marks a change of file type with T. A record it fails to read merges into the one
  // before it, and the file's unstaged part is then not hidden from the tasks.
  it.skipIf(isWindowsHost)(
    "commits no unstaged edit a task reaches through a staged file the working tree made a symlink",
    () => {
      commitThroughInstalledVp(
        {
          base: { "a.js": "base\n", "b.js": "base\n", "secret.js": "base\n" },
          staged: { "a.js": "staged\n", "b.js": "staged\n" },
          unstaged: { "secret.js": "PRIVATE\n" },
          rewrite: { files: ["a.js", "b.js"], text: "staged\n" },
          beforeCommit: ({ dir }) => {
            NodeFS.rmSync(NodePath.join(dir, "b.js"));
            NodeFS.symlinkSync("secret.js", NodePath.join(dir, "b.js"));
          },
        },
        ({ commit, dir, run }) => {
          expect(commit.status, commit.stderr).toBe(0);
          expect([run("show", "HEAD:secret.js"), run("show", ":secret.js")]).toEqual([
            "base",
            "base",
          ]);
          expect(NodeFS.readFileSync(NodePath.join(dir, "secret.js"), "utf8")).toBe("PRIVATE\n");
          expect(NodeFS.readlinkSync(NodePath.join(dir, "b.js"))).toBe("secret.js");
        },
      );
    },
  );

  // Only Windows separates folders with a backslash; elsewhere it is part of a file's name.
  it.skipIf(isWindowsHost)(
    "gives a task the staged file src\\file.js, not src/file.js with its unstaged edit",
    () => {
      commitThroughInstalledVp(
        {
          base: { "src/file.js": "base\n" },
          staged: { "src\\file.js": "staged\n" },
          unstaged: { "src/file.js": "PRIVATE\n" },
          rewrite: { files: ["src/file.js"], text: "formatted\n" },
        },
        ({ commit, dir, run }) => {
          expect(commit.status, commit.stderr).toBe(0);
          expect([run("show", "HEAD:src/file.js"), run("show", ":src/file.js")]).toEqual([
            "base",
            "base",
          ]);
          expect(NodeFS.readFileSync(NodePath.join(dir, "src/file.js"), "utf8")).toBe("PRIVATE\n");
        },
      );
    },
  );

  // Git reads a pathspec as a glob, so `file[1].txt` also names `file1.txt`.
  it.each([
    {
      label: "is partly staged beside a file a task's edit restores with a three-way apply",
      base: { "file[1].txt": "one\ntwo\n", "file1.txt": "base\n", "notes.txt": "base\n" },
      staged: { "file[1].txt": "ONE\ntwo\n", "notes.txt": "staged\n" },
      unstaged: {
        "file[1].txt": "ONE\nTWO\n",
        "file1.txt": "PRIVATE\n",
        "notes.txt": "unstaged\n",
      },
      rewrite: { files: ["notes.txt"], text: "unstaged\n" },
    },
    {
      label: "is staged and rewritten by a task",
      base: { "file[1].txt": "base\n", "file1.txt": "base\n" },
      staged: { "file[1].txt": "staged\n" },
      unstaged: { "file1.txt": "PRIVATE\n" },
      rewrite: { files: ["file[1].txt"], text: "formatted\n" },
    },
  ])("commits no unstaged edit of file1.txt when file[1].txt $label", (input) => {
    commitThroughInstalledVp(input, ({ commit, dir, run }) => {
      expect(commit.status, commit.stderr).toBe(0);
      expect(run("show", "HEAD:file1.txt")).toBe("base");
      expect(run("show", ":file1.txt")).toBe("base");
      expect(NodeFS.readFileSync(NodePath.join(dir, "file1.txt"), "utf8")).toBe("PRIVATE\n");
    });
  });

  describe("agent context budget", () => {
    // Each JSON the budget test imports gets a case below, so a new one fails until the hook knows it.
    it("finds the files the budget test records its values in", () => {
      expect(recordedBudgetFiles).toContain("apps/server/src/provider/agentContextBudget.json");
    });

    it.each([
      "AGENTS.md",
      TOOL,
      "packages/provider-core/src/server/orchestrationInstructions.ts",
      "apps/server/src/provider/CodexDeveloperInstructions.ts",
      BUDGET_TEST,
      ...recordedBudgetFiles,
    ])("is checked for %s", (file) => {
      expect(commitThroughHook({ staged: [file] })).toEqual(
        committedAfter(STAGED, RUN_BUDGET_TEST),
      );
    });

    it.each(["apps/web/AGENTS.md", "README.md"])("is not checked for %s", (file) => {
      expect(commitThroughHook({ staged: [file] })).toEqual(committedAfter(STAGED));
    });

    it("is checked for a tool moved out of the budget's inputs", () => {
      expect(
        commitThroughHook({ staged: [], moved: [{ from: TOOL, to: "moved.ts", staged: true }] }),
      ).toEqual(committedAfter(STAGED, RUN_BUDGET_TEST));
    });

    it("refuses a commit while a tool is moved out of the budget's inputs unstaged, and names it", () => {
      const result = commitThroughHook({
        staged: ["AGENTS.md"],
        moved: [{ from: TOOL, to: "moved.ts", staged: false }],
      });

      expect(result.committed).toBe(false);
      expect(result.output).toContain(`  ${TOOL}\n`);
    });

    // The test reads the working tree, so it would pass on edits the commit leaves out.
    it.each([
      {
        label: "AGENTS.md while the recorded budget has unstaged edits",
        staged: ["AGENTS.md"],
        unstaged: ["apps/server/src/provider/agentContextBudget.json"],
      },
      {
        label: "part of AGENTS.md",
        staged: ["AGENTS.md"],
        unstaged: ["AGENTS.md"],
      },
      {
        label: "a tool while its contract and recorded inputs have unstaged edits",
        staged: [TOOL],
        unstaged: [
          "apps/server/src/provider/mcpToolInputContracts.json",
          "packages/contracts/src/orchestratorMcp.ts",
        ],
      },
    ])("refuses a commit of $label and names the files", (input) => {
      const result = commitThroughHook(input);

      expect(result.committed).toBe(false);
      expect(result.commands).toEqual([STAGED]);
      for (const file of input.unstaged) expect(result.output).toContain(`  ${file}\n`);
    });

    it("commits with unstaged edits outside the budget's inputs", () => {
      expect(commitThroughHook({ staged: ["AGENTS.md"], unstaged: ["README.md"] })).toEqual(
        committedAfter(STAGED, RUN_BUDGET_TEST),
      );
    });

    it("commits a change outside the budget's inputs while its inputs have unstaged edits", () => {
      expect(
        commitThroughHook({
          staged: ["README.md"],
          unstaged: ["apps/server/src/provider/agentContextBudget.json"],
        }),
      ).toEqual(committedAfter(STAGED));
    });
  });
});
