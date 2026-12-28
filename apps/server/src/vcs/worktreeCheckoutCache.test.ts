// @effect-diagnostics nodeBuiltinImport:off - Fixtures drive git and cp directly and read raw stat data.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Result from "effect/Result";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { initRepoWithCommit, makeFailedGitHandle, makeTmpDir } from "./GitVcsDriverCore.testkit.ts";
import { makeWorktreeCheckoutCache } from "./worktreeCheckoutCache.ts";

// Tests close their own scope first, so background cache builds finish before the temp folder goes.
const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-checkout-cache-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// macOS clones for real; elsewhere `cp -a` stands in, keeping mtimes like a clone does.
const testCloner = Effect.gen(function* () {
  const native = yield* CheckoutCloner.CheckoutCloner.pipe(Effect.provide(CheckoutCloner.layer));
  return (
    native ??
    ((source: string, destination: string) =>
      Effect.try({
        try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
        catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
      }))
  );
});

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();

// Holds every deletion under `prefix` until `release`, as a slow disk with a large folder does.
const holdDeletions = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const fsp = (NodeModule.createRequire(import.meta.url)("node:fs") as typeof import("node:fs"))
        .promises;
      const { rm } = fsp;
      const gate = Promise.withResolvers<void>();
      const deleted = Promise.withResolvers<void>();
      fsp.rm = async (target, options) => {
        if (!String(target).startsWith(prefix)) return rm(target, options);
        await gate.promise;
        await rm(target, options);
        deleted.resolve();
      };
      NodeModule.syncBuiltinESMExports();
      return { fsp, rm, gate, deleted };
    }),
    ({ fsp, rm, gate }) =>
      Effect.sync(() => {
        gate.resolve();
        fsp.rm = rm;
        NodeModule.syncBuiltinESMExports();
      }),
  ).pipe(
    Effect.map(({ gate, deleted }) => ({
      release: Effect.sync(() => gate.resolve()),
      deleted: Effect.promise(() => deleted.promise),
    })),
  );

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-checkout-cache-" });
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  sh(repo, ["config", "user.name", "Test"]);
  sh(repo, ["config", "user.email", "test@test.com"]);
  sh(repo, ["config", "filter.probe.smudge", "cat"]);
  sh(repo, ["config", "filter.probe.clean", "cat"]);
  NodeFS.writeFileSync(
    NodePath.join(repo, ".gitattributes"),
    "*.bat text eol=crlf\n*.gen filter=probe\n",
  );
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# test\n");
  NodeFS.writeFileSync(NodePath.join(repo, "run.bat"), "echo hi\r\n");
  NodeFS.mkdirSync(NodePath.join(repo, "src"));
  NodeFS.writeFileSync(NodePath.join(repo, "src", "tool.sh"), "#!/bin/sh\n", { mode: 0o755 });
  NodeFS.symlinkSync("README.md", NodePath.join(repo, "readme-link"));
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "initial"]);

  const spawned: Array<ReadonlyArray<string>> = [];
  const failing = { subcommand: "add", left: 0, stderr: "" };
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
    const args = command.args.map(String);
    spawned.push(args);
    if (failing.left === 0 || !args.includes(failing.subcommand) || args.includes("-h"))
      return delegate.spawn(command);
    failing.left -= 1;
    return Effect.succeed(makeFailedGitHandle(failing.stderr));
  });
  const clone = yield* testCloner;
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(CheckoutCloner.CheckoutCloner, clone),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      }),
    );
  const driver = yield* provide(makeGitVcsDriverCore());
  const { worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
  const cache = (yield* provide(
    makeWorktreeCheckoutCache({ cacheDir: worktreeCheckoutCacheDir, execute: driver.execute }),
  ))!;
  // Both caches look for dead sessions as they start, which must not meet the ones a test plants.
  yield* driver.clearWorktreeCheckoutCache;
  yield* provide(cache.clear);
  const create = (name: string, refName = "main", fastCheckout = true) =>
    provide(
      driver.createWorktree(
        { cwd: repo, refName, newRefName: name, path: NodePath.join(root, name) },
        { fastCheckout },
      ),
    ).pipe(Effect.map(({ worktree }) => worktree.path));
  // Whether the last creation of `name` checked out with Git rather than cloning.
  const checkedOutWithGit = (name: string) =>
    spawned.some(
      (args) =>
        args.includes("add") &&
        args.includes(NodePath.join(root, name)) &&
        !args.includes("--no-checkout"),
    );
  const addsOf = (name: string) =>
    spawned.filter((args) => args.includes("add") && args.includes(NodePath.join(root, name)));
  return {
    root,
    repo,
    create,
    checkedOutWithGit,
    addsOf,
    failing,
    cacheDir: worktreeCheckoutCacheDir,
    build: (worktreePath: string) => provide(cache.build(worktreePath)),
    clear: provide(cache.clear),
    makeDriver: () => provide(makeGitVcsDriverCore()),
  };
});

// Every tracked file and its type, mode and contents, so two checkouts can be compared.
const snapshot = (worktreePath: string) =>
  sh(worktreePath, ["ls-files", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((name) => {
      const file = NodePath.join(worktreePath, name);
      const stat = NodeFS.lstatSync(file);
      return [
        name,
        stat.mode,
        stat.isSymbolicLink() ? NodeFS.readlinkSync(file) : NodeFS.readFileSync(file, "utf8"),
      ];
    });

// Git's recorded stat data matches each file, so status will not re-read them.
const indexMatchesFiles = (worktreePath: string) => {
  const debug = sh(worktreePath, ["ls-files", "--debug"]);
  for (const block of debug.split(/\n(?=\S)/)) {
    const name = block.split("\n")[0]!;
    const ino = Number(block.match(/ino: (\d+)/)![1]);
    const size = Number(block.match(/size: (\d+)/)![1]);
    const stat = NodeFS.lstatSync(NodePath.join(worktreePath, name), { bigint: true });
    if (ino !== Number(stat.ino & 0xffff_ffffn) || size !== Number(stat.size)) return false;
  }
  return true;
};

const gitSupportsCache = (() => {
  try {
    const version = NodeChildProcess.execFileSync("git", ["--version"], { encoding: "utf8" });
    const match = /(\d+)\.(\d+)/.exec(version);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > 2 || (major === 2 && minor >= 42);
  } catch {
    return false;
  }
})();

it.effect.runIf(isWindowsHost)("uses Git checkout on Windows even with fast checkout enabled", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const driver = yield* makeGitVcsDriverCore();
    const { initialBranch } = yield* initRepoWithCommit(cwd).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
    );
    const worktreePath = NodePath.join(yield* makeTmpDir(), "worktree");
    const { worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
    const cache = yield* makeWorktreeCheckoutCache({
      cacheDir: worktreeCheckoutCacheDir,
      execute: driver.execute,
    });

    assert.isUndefined(cache);
    yield* driver.createWorktree(
      { cwd, refName: initialBranch, newRefName: "fast", path: worktreePath },
      { fastCheckout: true },
    );
    assert.deepStrictEqual(snapshot(worktreePath), snapshot(cwd));
    assert.equal(sh(worktreePath, ["status", "--porcelain"]), "");
  }).pipe(
    Effect.provideService(CheckoutCloner.CheckoutCloner, () => Effect.die("Unexpected clone")),
    Effect.provide(layerTest),
  ),
);

const skipCacheTests = isWindowsHost || !symlinksSupported || !gitSupportsCache;
// quarantine: AB#9814 The copy fixture needs POSIX file modes and cp -a.
describe.skipIf(skipCacheTests)("worktree checkout cache", () => {
  it.effect("retires a private checkout copy when its last reader finishes", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);
      const copy = cacheEntry(fixture);
      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.isFalse(NodeFS.existsSync(copy));
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("clones a cached checkout that matches what git worktree add writes", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
      assert.equal(sh(fast, ["rev-parse", "--abbrev-ref", "HEAD"]), "fast");
      assert.isTrue(indexMatchesFiles(fast));
      // The clone has its own files: editing one leaves the cache and the other worktree alone.
      NodeFS.writeFileSync(NodePath.join(fast, "README.md"), "changed\n");
      assert.equal(sh(stock, ["status", "--porcelain"]), "");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { name: "repeats a one-off failure once", failures: 1, known: false, adds: 2 },
    { name: "reports a failure that comes back", failures: 9, known: false, adds: 2 },
    { name: "does not repeat a known failure", failures: 9, known: true, adds: 1 },
  ])("$name when it registers the worktree of a cached checkout", ({ failures, known, adds }) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      fixture.failing.left = failures;
      fixture.failing.stderr = known
        ? "fatal: 'fast' is already checked out at '/elsewhere'"
        : "fatal: Could not write new index file.";
      const warnings: Array<unknown> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });

      const outcome = yield* fixture
        .create("fast")
        .pipe(Effect.result, Effect.provide(Logger.layer([logger])));

      assert.equal(Result.isSuccess(outcome), failures === 1);
      assert.deepEqual(
        fixture.addsOf("fast").map((args) => args.includes("--no-checkout")),
        [true, false].slice(0, adds),
      );
      assert.equal(
        JSON.stringify(warnings).split("fatal: Could not write new index file.").length - 1,
        adds - 1,
      );
      if (failures > 1) assert.equal(sh(fixture.repo, ["branch", "--list", "fast"]), "");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("moves an older cached checkout to the requested commit", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "added.txt"), "new file\n");
      NodeFS.rmSync(NodePath.join(fixture.repo, "run.bat"));
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "newer"]);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("caches a far newer commit by moving the older cached checkout", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      NodeFS.mkdirSync(NodePath.join(fixture.repo, "many"));
      for (let index = 0; index < 600; index++) {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "many", `${index}.txt`), `${index}\n`);
      }
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "many files"]);
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
      assert.isTrue(indexMatchesFiles(fast));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("runs no second git worktree add over a partial worktree it could not remove", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      // This hook makes the cache give the checkout back to Git once the worktree is registered.
      const hook = NodePath.join(fixture.repo, ".git", "hooks", "post-index-change");
      NodeFS.writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
      Object.assign(fixture.failing, { subcommand: "remove", left: 1, stderr: "fatal: busy" });

      const error = yield* fixture.create("fast").pipe(Effect.flip);

      assert.include(error.message, "could not remove the partially created worktree");
      assert.notInclude(error.detail, fixture.root);
      assert.deepEqual(
        fixture.addsOf("fast").map((args) => args.includes("--no-checkout")),
        [true],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("runs the post-checkout hook as git worktree add would", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      const marker = NodePath.join(fixture.root, "hook-args");
      const hook = NodePath.join(fixture.repo, ".git", "hooks", "post-checkout");
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho "$@" > "${marker}"\n`, { mode: 0o755 });

      yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      const commit = sh(fixture.repo, ["rev-parse", "main"]);
      assert.equal(NodeFS.readFileSync(marker, "utf8").trim(), `${"0".repeat(40)} ${commit} 1`);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("checks out with Git when the checkout adds a post-index-change hook", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const marker = NodePath.join(fixture.root, "index-hook-runs");
      NodeFS.mkdirSync(NodePath.join(fixture.repo, ".hooks"));
      const hook = NodePath.join(fixture.repo, ".hooks", "post-index-change");
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho ran >> "${marker}"\n`);
      sh(fixture.repo, ["add", "--chmod=+x", hook]);
      sh(fixture.repo, ["commit", "-qm", "tracked hooks"]);
      yield* fixture.build(yield* fixture.create("base", "main", false));
      sh(fixture.repo, ["config", "core.hooksPath", ".hooks"]);
      NodeFS.rmSync(marker, { force: true });

      yield* fixture.create("fallback");
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      assert.isTrue(NodeFS.existsSync(marker));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("clones the branch Git checks out when a tag has the same name", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      sh(fixture.repo, ["tag", "fast"]);
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "README.md"), "# newer\n");
      sh(fixture.repo, ["commit", "-qam", "newer"]);
      const stock = yield* fixture.create("stock", "main", false);
      yield* fixture.build(stock);

      const fast = yield* fixture.create("fast");
      assert.isFalse(fixture.checkedOutWithGit("fast"));
      assert.deepStrictEqual(snapshot(fast), snapshot(stock));
      assert.equal(sh(fast, ["status", "--porcelain"]), "");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("does not cache checkouts whose attributes name a filter", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      NodeFS.writeFileSync(NodePath.join(fixture.repo, ".gitattributes"), "*.bin filter=lfs\n");
      NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.bin"), "pointer\n");
      sh(fixture.repo, ["add", "-A"]);
      sh(fixture.repo, ["commit", "-qm", "lfs"]);
      yield* fixture.build(yield* fixture.create("stock", "main", false));
      yield* fixture.create("next");
      assert.isTrue(fixture.checkedOutWithGit("next"));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const cacheEntry = (fixture: { cacheDir: string }) => {
    const sessionDir = NodeFS.readdirSync(fixture.cacheDir).find(
      (name) => name.startsWith("session-") && !name.endsWith(".lock"),
    );
    assert.isDefined(sessionDir);
    const [bucket] = NodeFS.readdirSync(NodePath.join(fixture.cacheDir, sessionDir));
    const [entry] = NodeFS.readdirSync(NodePath.join(fixture.cacheDir, sessionDir, bucket!));
    return NodePath.join(fixture.cacheDir, sessionDir, bucket!, entry!, "files");
  };

  it.effect(
    "sweeps dead owner sessions and legacy layouts without touching live sessions, and clear deletes idle copies immediately",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        NodeFS.mkdirSync(fixture.cacheDir, { recursive: true });
        // Plant legacy 16-hex bucket and leftover temp folders from an older layout.
        const legacyBucket = NodePath.join(fixture.cacheDir, "a".repeat(16));
        const legacyStaging = NodePath.join(fixture.cacheDir, ".staging-legacy");
        const legacyTrash = NodePath.join(fixture.cacheDir, ".trash-legacy");
        for (const dir of [legacyBucket, legacyStaging, legacyTrash]) {
          NodeFS.mkdirSync(dir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(dir, "file"), "stale");
        }

        // Spawn a live sibling owner holding an exclusive SQLite lock on its session.
        const liveSession = "session-11111111-1111-4111-8111-111111111111";
        const liveDir = NodePath.join(fixture.cacheDir, liveSession);
        const liveLock = NodePath.join(fixture.cacheDir, `${liveSession}.lock`);
        NodeFS.mkdirSync(NodePath.join(liveDir, "b".repeat(16)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(liveDir, "b".repeat(16), "marker"), "live");
        const holder = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            `const { DatabaseSync } = require("node:sqlite");
             const db = new DatabaseSync(process.argv[1], { timeout: 0 });
             db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
             process.stdout.write("LOCKED\\n");
             setInterval(() => {}, 1000);`,
            liveLock,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              holder.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          }),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              let out = "";
              holder.stdout.on("data", (chunk: Buffer) => {
                out += chunk.toString("utf8");
                if (out.includes("LOCKED")) resolve();
              });
              holder.once("exit", () => {
                if (!out.includes("LOCKED")) reject(new Error("holder exited before locking"));
              });
            }),
        );

        // Clearing sweeps legacy layouts while preserving the live sibling session.
        yield* fixture.clear;
        assert.isFalse(NodeFS.existsSync(legacyBucket));
        assert.isFalse(NodeFS.existsSync(legacyStaging));
        assert.isFalse(NodeFS.existsSync(legacyTrash));
        assert.isTrue(NodeFS.existsSync(liveDir));
        assert.isTrue(NodeFS.existsSync(liveLock));

        // Kill the sibling owner; the next sweep removes its session directory and lockfile.
        const holderExited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
        holder.kill("SIGKILL");
        yield* Effect.promise(() => holderExited);
        yield* fixture.clear;
        assert.isFalse(NodeFS.existsSync(liveDir));
        assert.isFalse(NodeFS.existsSync(liveLock));

        // Building a local copy and calling clear removes the copy from disk immediately.
        const stock = yield* fixture.create("stock", "main", false);
        yield* fixture.build(stock);
        const copy = cacheEntry(fixture);
        assert.isTrue(NodeFS.existsSync(copy));
        yield* fixture.clear;
        assert.isFalse(NodeFS.existsSync(copy));
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("sweeps and locks sessions without disk work on the server's thread", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const dead = NodePath.join(fixture.cacheDir, "session-22222222-2222-4222-8222-222222222222");
      NodeFS.mkdirSync(dead, { recursive: true });
      const stock = yield* fixture.create("stock", "main", false);

      const calls = yield* Effect.scoped(
        Effect.gen(function* () {
          const recorded = yield* recordSyncDiskCalls(fixture.cacheDir);
          yield* fixture.clear;
          yield* fixture.build(stock);
          return [...recorded];
        }),
      );

      assert.deepEqual(calls, []);
      assert.isFalse(NodeFS.existsSync(dead));
      assert.isFalse(NodeFS.existsSync(`${dead}.lock`));
      assert.isTrue(NodeFS.existsSync(cacheEntry(fixture)));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("starts Git without waiting for the sweep of dead sessions", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const dead = NodePath.join(fixture.cacheDir, "session-33333333-3333-4333-8333-333333333333");
      NodeFS.mkdirSync(dead, { recursive: true });
      const deletions = yield* holdDeletions(dead);

      yield* fixture.makeDriver();
      assert.isTrue(NodeFS.existsSync(dead));

      yield* deletions.release;
      yield* deletions.deleted;
      assert.isFalse(NodeFS.existsSync(dead));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("sweeps the other dead sessions when one session's lock is unreadable", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const sessionDir = (digit: string) =>
        NodePath.join(
          fixture.cacheDir,
          `session-${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
        );
      // One unreadable lock on each side, whichever way the folder lists.
      for (const digit of ["0", "5", "f"]) {
        NodeFS.mkdirSync(sessionDir(digit), { recursive: true });
        NodeFS.writeFileSync(
          `${sessionDir(digit)}.lock`,
          digit === "5" ? "" : "not a database ".repeat(100),
        );
      }

      yield* fixture.clear;

      assert.isFalse(NodeFS.existsSync(sessionDir("5")));
      assert.isFalse(NodeFS.existsSync(`${sessionDir("5")}.lock`));
      assert.isTrue(NodeFS.existsSync(sessionDir("0")));
      assert.isTrue(NodeFS.existsSync(sessionDir("f")));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    {
      name: "a cached file changed",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "README.md"), "tampered with\n"),
    },
    {
      name: "a file was added to the cache",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        NodeFS.writeFileSync(NodePath.join(cacheEntry(fixture), "src", "extra.txt"), "extra\n"),
    },
    {
      name: "the repository's checkout settings changed",
      change: (fixture: { cacheDir: string; repo: string; root: string }) =>
        sh(fixture.repo, ["config", "core.autocrlf", "true"]),
    },
    {
      // Moving the cached checkout forward would keep README.md's old line endings.
      name: "attributes changed since the cached commit",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        NodeFS.appendFileSync(
          NodePath.join(fixture.repo, ".gitattributes"),
          "*.md text eol=crlf\n",
        );
        sh(fixture.repo, ["commit", "-qam", "crlf markdown"]);
      },
    },
    {
      // On a case-insensitive volume the new file would land in the cached `src` folder.
      name: "a new folder's name differs only in case",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        // Plumbing, because a case-insensitive volume cannot hold both folders.
        NodeFS.writeFileSync(NodePath.join(fixture.root, "b.txt"), "b\n");
        const blob = sh(fixture.repo, ["hash-object", "-w", NodePath.join(fixture.root, "b.txt")]);
        sh(fixture.repo, ["update-index", "--add", "--cacheinfo", `100644,${blob},Src/b.txt`]);
        sh(fixture.repo, ["commit", "-qm", "case folder"]);
      },
    },
    {
      // Git would run this hook during its own checkout, with its own environment.
      name: "the move adds a post-index-change hook",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        const hook = NodePath.join(fixture.repo, ".hooks", "post-index-change");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        NodeFS.writeFileSync(hook, "#!/bin/sh\n");
        sh(fixture.repo, ["add", "--chmod=+x", hook]);
        sh(fixture.repo, ["commit", "-qm", "hook"]);
        sh(fixture.repo, ["config", "core.hooksPath", ".hooks"]);
      },
    },
    {
      // The cached tree has the rule but no matching file; the move would run the filter itself.
      name: "the move adds a file that uses a filter",
      change: (fixture: { cacheDir: string; repo: string; root: string }) => {
        NodeFS.writeFileSync(NodePath.join(fixture.repo, "asset.gen"), "generated\n");
        sh(fixture.repo, ["add", "-A"]);
        sh(fixture.repo, ["commit", "-qm", "generated asset"]);
      },
    },
  ])("checks out with Git when $name", ({ change }) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* fixture.build(yield* fixture.create("base", "main", false));
      change(fixture);

      const created = yield* fixture.create("fallback");
      assert.isTrue(fixture.checkedOutWithGit("fallback"));
      const stock = yield* fixture.create("stock", "main", false);
      assert.deepStrictEqual(snapshot(created), snapshot(stock));
      assert.equal(sh(created, ["status", "--porcelain"]), "");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});
