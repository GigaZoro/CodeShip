import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ParkedWork from "./ParkedWork.ts";

// Stands for a credential in the server's environment.
process.env.T3_PARK_TEST_SECRET = "secret";

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layer = ParkedWork.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-parked-" }).pipe(Layer.provide(services)),
  ),
  Layer.provideMerge(services),
);

/** A checkout whose one commit exists nowhere else. `git` runs there unless given another folder. */
const repo = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const parked = yield* ParkedWork.ParkedWork;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-parked-repo-" });
  const git = (args: ReadonlyArray<string>, at = cwd) =>
    driver
      .execute({ operation: "test.parked", cwd: at, args: [...args] })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const commit = (message: string) =>
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", message]);
  yield* git(["init", "-b", "main"]);
  yield* fileSystem.writeFileString(`${cwd}/a.txt`, "a");
  yield* git(["add", "a.txt"]);
  yield* commit("a");
  // Each test names its own thread: one thread's finished handoff is not run again.
  const input = (threadId: string, handoffCommand: string | null = null) => ({
    threadId,
    title: "Implement AB#1",
    worktreePath: cwd,
    branch: "main",
    activityAtMs: 1_700_000_000_000,
    handoffCommand,
    stillIdle: Effect.succeed(true),
  });
  return { cwd, git, commit, fileSystem, parked, input, stateDir: config.stateDir };
});

/** The same checkout with an origin that holds its main, and `feature` one local commit ahead. */
const repoWithOrigin = Effect.gen(function* () {
  const made = yield* repo;
  const { fileSystem, git, commit, parked, input, cwd } = made;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-parked-origin-" });
  const origin = `${root}/origin.git`;
  yield* git(["init", "--bare", "-b", "main", origin]);
  yield* git(["remote", "add", "origin", origin]);
  yield* git(["push", "origin", "main"]);
  yield* git(["switch", "-c", "feature"]);
  yield* commit("feature work");
  const tip = yield* git(["rev-parse", "HEAD"]);
  /** Runs git in a second clone of the origin, as another machine would. */
  const elsewhere = Effect.fnUntraced(function* (commands: ReadonlyArray<ReadonlyArray<string>>) {
    const other = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-parked-other-" });
    yield* git(["clone", origin, other]);
    for (const args of commands) {
      yield* git(["-c", "user.email=t@t", "-c", "user.name=t", ...args], other);
    }
  });
  /** Parks the tip by both ways in: the chat's own checkout, and the project once that is gone. */
  const parkBothWays = Effect.fnUntraced(function* (
    threadId: string,
    branch: string | null = "feature",
  ) {
    const result = yield* parked.park({ ...input(threadId), branch });
    const removed = yield* parked.parkBranchTip({
      threadId: `${threadId}-removed`,
      repositoryPath: cwd,
      branch,
      sha: tip,
    });
    const ref = `refs/t3/parked/${threadId.replace(":", "-")}`;
    // The pin stays whatever the answer is.
    assert.equal(yield* git(["rev-parse", `${ref}/${tip}`]), tip);
    assert.equal(yield* git(["rev-parse", `${ref}-removed/${tip}`]), tip);
    const outcome = (one: ParkedWork.ParkResult) =>
      one.status === "parked" ? one.recovery : one.reason;
    assert.equal(outcome(removed), outcome(result));
    return outcome(result);
  });
  return { ...made, origin, tip, elsewhere, parkBothWays };
});

it.layer(layer)("ParkedWork", (it) => {
  it.effect("pins the branch tip and leaves the working files and staging as they are", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, cwd, fileSystem } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        yield* fileSystem.writeFileString(`${cwd}/a.txt`, "staged");
        yield* git(["add", "a.txt"]);
        yield* fileSystem.writeFileString(`${cwd}/new.txt`, "untracked");
        const before = yield* git(["status", "--porcelain=v1"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        const result = yield* parked.park(input("thread:one"));
        assert.deepEqual(result, {
          status: "parked",
          sha: head,
          ref: `refs/t3/parked/thread-one/${head}`,
          recovery: "remote",
        });
        assert.equal(yield* git(["rev-parse", `refs/t3/parked/thread-one/${head}`]), head);
        assert.equal(yield* git(["status", "--porcelain=v1"]), before);
      }),
    ),
  );

  it.effect.skipIf(isWindowsHost)(
    "holds a failed handoff, and runs a finished one again only for new commits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { parked, input, stateDir, fileSystem, commit } = yield* repo;
          const marker = `${stateDir}/handoff-ran`;
          const failing = yield* parked.park(
            input("thread:handoff", "echo tracker down >&2; exit 3"),
          );
          assert.equal(failing.status, "held");
          if (failing.status === "held") {
            assert.equal(failing.reason, "handoff-failed");
            // The detail reaches logs, so it carries nothing the command printed.
            assert.equal(failing.detail, "handoff command exited with code 3");
          }
          const command = `echo "$T3_PARK_SHA" >> "${marker}"`;
          const first = yield* parked.park(input("thread:handoff", command));
          // The tracker owns the work now, so a commit that is only here does not hold it.
          assert.equal(first.status === "parked" ? first.recovery : null, "handoff");
          yield* parked.park(input("thread:handoff", command));
          assert.lengthOf((yield* fileSystem.readFileString(marker)).trim().split("\n"), 1);
          yield* commit("b");
          yield* parked.park(input("thread:handoff", command));
          assert.lengthOf((yield* fileSystem.readFileString(marker)).trim().split("\n"), 2);
        }),
      ),
  );

  it.effect.skipIf(isWindowsHost)(
    "holds an uncertain handoff without replaying the external effect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { parked, input, stateDir, fileSystem, git } = yield* repo;
          const marker = `${stateDir}/uncertain-ran`;
          const request = input(
            "thread:uncertain",
            `echo "$T3_PARK_IDEMPOTENCY_KEY" >> "${marker}"; exit 3`,
          );
          assert.equal((yield* parked.park(request)).status, "held");
          assert.equal((yield* parked.park(request)).status, "held");
          assert.match(yield* fileSystem.readFileString(marker), /^[a-f0-9]{64}\n$/);
          const tip = yield* git(["rev-parse", "HEAD"]);
          assert.equal(yield* git(["rev-parse", `refs/t3/parked/thread-uncertain/${tip}`]), tip);
        }),
      ),
  );

  it.effect.skipIf(isWindowsHost)(
    "shares one dispatch per episode while preserving the full owner identity",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { parked, input, stateDir, fileSystem } = yield* repo;
          const marker = `${stateDir}/distinct-ran`;
          const command = `echo "$T3_PARK_IDEMPOTENCY_KEY" >> "${marker}"`;
          const request = input("thread:collides", command);
          yield* Effect.all([parked.park(request), parked.park(request)], {
            concurrency: "unbounded",
          });
          yield* parked.park(input("thread-collides", command));
          const keys = (yield* fileSystem.readFileString(marker)).trim().split("\n");
          assert.equal(new Set(keys).size, 2);
          assert.lengthOf(keys, 2);
        }),
      ),
  );

  it.effect.skipIf(isWindowsHost)(
    "holds the same operation after interruption before a successful receipt",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { parked, input, stateDir, fileSystem } = yield* repo;
          const marker = `${stateDir}/interrupted-ran`;
          const request = input(
            "thread:interrupted",
            `echo "$T3_PARK_IDEMPOTENCY_KEY" >> "${marker}"`,
          );
          assert.equal((yield* parked.park(request)).status, "parked");
          const id = (yield* fileSystem.readFileString(marker)).trim();
          assert.match(id, /^[a-f0-9]{64}$/);
          const receipt = `${stateDir}/parked-work/op-${id}.receipt`;
          yield* fileSystem.writeFileString(receipt, "");
          assert.equal((yield* parked.park(request)).status, "held");
          // Reconcile against the tracker's successful operation without rerunning the command.
          yield* fileSystem.writeFileString(receipt, id);
          assert.equal((yield* parked.park(request)).status, "parked");
          assert.equal(yield* fileSystem.readFileString(marker), `${id}\n`);
        }),
      ),
  );

  // POSIX shell fixtures; the command language is the host's on Windows.
  it.effect.skipIf(isWindowsHost)("runs the handoff without the server's other variables", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, stateDir, fileSystem } = yield* repo;
        const seen = `${stateDir}/handoff-env`;
        yield* parked.park(
          input(
            "thread:environment",
            `env > "${seen}"; printf '%s %s' "$T3_PARK_SHA" "$T3_PARK_BRANCH" > "${seen}.ids"`,
          ),
        );
        const head = yield* git(["rev-parse", "HEAD"]);
        assert.equal(yield* fileSystem.readFileString(`${seen}.ids`), `${head} main`);
        const names = (yield* fileSystem.readFileString(seen))
          .split("\n")
          .map((line) => line.split("=")[0]);
        assert.include(names, "PATH");
        assert.notInclude(names, "T3_PARK_TEST_SECRET");
      }),
    ),
  );

  it.effect("does not run the handoff once the chat woke", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, input } = yield* repo;
        const result = yield* parked.park({
          ...input("thread:woke", "exit 3"),
          stillIdle: Effect.succeed(false),
        });
        assert.equal(result.status === "held" ? result.reason : null, "wake-raced");
      }),
    ),
  );

  // POSIX shell fixtures.
  it.effect.skipIf(isWindowsHost)(
    "runs no hook, filter or fsmonitor the repository configures",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { git, parked, input, cwd, fileSystem, stateDir, elsewhere } =
            yield* repoWithOrigin;
          yield* git(["push", "origin", "feature"]);
          // The tip has moved on there, so the look for it also fetches.
          yield* elsewhere([
            ["switch", "feature"],
            ["commit", "--allow-empty", "-m", "more"],
            ["push", "origin", "feature"],
          ]);
          const ran = `${stateDir}/ran`;
          yield* git(["config", "filter.spy.clean", `touch "${ran}-filter"; cat`]);
          yield* git(["config", "core.fsmonitor", `touch "${ran}-fsmonitor"; false`]);
          yield* fileSystem.writeFileString(`${cwd}/.gitattributes`, "*.txt filter=spy\n");
          // Same size, so a command that compares the working tree would read the content.
          yield* fileSystem.writeFileString(`${cwd}/a.txt`, "b");
          yield* fileSystem.writeFileString(
            `${cwd}/.git/hooks/reference-transaction`,
            `#!/bin/sh\ntouch "${ran}-hook"\n`,
          );
          yield* fileSystem.chmod(`${cwd}/.git/hooks/reference-transaction`, 0o755);
          const result = yield* parked.park({ ...input("thread:spies"), branch: "feature" });
          assert.equal(result.status, "parked");
          for (const name of ["filter", "fsmonitor", "hook"]) {
            assert.isFalse(yield* fileSystem.exists(`${ran}-${name}`), `${name} ran`);
          }
        }),
      ),
  );

  // POSIX shell fixtures.
  it.effect.skipIf(isWindowsHost)("runs a finished handoff again once its command changed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, input, stateDir, fileSystem } = yield* repo;
        const marker = `${stateDir}/handoff-changed`;
        yield* parked.park(input("thread:changed", `echo a >> "${marker}"`));
        yield* parked.park(input("thread:changed", `echo b >> "${marker}"`));
        assert.equal(yield* fileSystem.readFileString(marker), "a\nb\n");
        // The command can hold a token, so the finished marker keeps only a digest.
        const done = yield* fileSystem.readDirectory(`${stateDir}/parked-work`);
        for (const name of done) {
          const kept = yield* fileSystem.readFileString(`${stateDir}/parked-work/${name}`);
          assert.notInclude(kept, "echo");
        }
      }),
    ),
  );

  it.effect("replaces a symbolic parked ref instead of moving the branch it names", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, commit, parked, input } = yield* repoWithOrigin;
        const first = yield* git(["rev-parse", "HEAD"]);
        yield* git(["branch", "other"]);
        yield* commit("b");
        yield* git(["push", "origin", "feature"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        const ref = `refs/t3/parked/thread-symbolic/${head}`;
        yield* git(["symbolic-ref", ref, "refs/heads/other"]);
        const result = yield* parked.park(input("thread:symbolic"));
        assert.equal(result.status, "parked");
        assert.equal(yield* git(["rev-parse", "refs/heads/other"]), first);
        assert.equal(yield* git(["rev-parse", ref]), head);
      }),
    ),
  );

  // POSIX shell fixtures.
  it.effect.skipIf(isWindowsHost)("fetches no object a partial clone is missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, cwd, fileSystem, stateDir } = yield* repo;
        const ran = `${stateDir}/transport-ran`;
        const head = yield* git(["rev-parse", "HEAD"]);
        yield* git(["config", "core.repositoryformatversion", "1"]);
        yield* git(["config", "extensions.partialClone", "origin"]);
        yield* git(["config", "remote.origin.url", "ssh://example.invalid/repo"]);
        yield* git(["config", "remote.origin.promisor", "true"]);
        yield* git(["config", "core.sshCommand", `touch "${ran}"; false`]);
        yield* fileSystem.remove(`${cwd}/.git/objects/${head.slice(0, 2)}/${head.slice(2)}`);
        const result = yield* parked.park(input("thread:partial"));
        assert.equal(result.status === "held" ? result.reason : null, "ref-failed");
        assert.isFalse(yield* fileSystem.exists(ran));
      }),
    ),
  );

  it.effect("holds with the git failure when the branch tip cannot be read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, input, cwd, fileSystem } = yield* repo;
        yield* fileSystem.writeFileString(`${cwd}/.git/HEAD`, "ref: refs/heads/unborn\n");
        const result = yield* parked.park(input("thread:unborn"));
        assert.equal(result.status === "held" ? result.reason : null, "ref-failed");
        assert.equal(result.status === "held" ? result.detail : null, "git rev-parse exited 128");
      }),
    ),
  );

  it.effect("pins a branch tip in the project repository without a checkout of its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, cwd, tip } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        const result = yield* parked.parkBranchTip({
          threadId: "thread:gone",
          repositoryPath: cwd,
          branch: "feature",
          sha: tip,
        });
        assert.deepEqual(result, {
          status: "parked",
          sha: tip,
          ref: `refs/t3/parked/thread-gone/${tip}`,
          recovery: "remote",
        });
        assert.equal(yield* git(["rev-parse", `refs/t3/parked/thread-gone/${tip}`]), tip);
      }),
    ),
  );

  it.effect("holds a commit that is only in this repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, commit, parkBothWays, parked, input, tip } = yield* repoWithOrigin;
        assert.equal(yield* parkBothWays("thread:unique"), "local-only");
        assert.deepEqual(yield* parked.park({ ...input("thread:unique"), branch: "feature" }), {
          status: "held",
          reason: "local-only",
          detail: `refs/t3/parked/thread-unique/${tip} kept; no branch of a remote holds it`,
        });
        // An older commit of the branch on the remote is not a copy of the newer one.
        yield* git(["push", "origin", "feature"]);
        yield* commit("newer");
        const newer = yield* parked.park({ ...input("thread:newer"), branch: "feature" });
        assert.equal(newer.status === "held" ? newer.reason : null, "local-only");
      }),
    ),
  );

  it.effect("holds a commit of a repository without a remote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, input } = yield* repo;
        const result = yield* parked.park(input("thread:no-remote"));
        assert.equal(result.status === "held" ? result.reason : null, "local-only");
      }),
    ),
  );

  it.effect("parks a commit any branch of a remote holds, under whatever name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, tip, elsewhere, origin } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature:parked/copy"]);
        assert.equal(yield* parkBothWays("thread:renamed"), "remote");
        assert.equal(yield* parkBothWays("thread:detached", null), "remote");

        // The branch was pushed and moved on from elsewhere, so this repository tracks neither.
        yield* git(["push", "origin", ":parked/copy", `${tip}:refs/heads/feature`]);
        yield* elsewhere([
          ["switch", "feature"],
          ["commit", "--allow-empty", "-m", "more"],
          ["push", "origin", "feature"],
        ]);
        yield* git(["update-ref", "-d", "refs/remotes/origin/feature"]);
        assert.equal(yield* parkBothWays("thread:moved"), "remote");

        // A copy on another remote counts as well.
        yield* git(["push", "origin", ":feature"]);
        yield* git(["init", "--bare", "-b", "main", `${origin}-backup`]);
        yield* git(["remote", "add", "backup", `${origin}-backup`]);
        assert.equal(yield* parkBothWays("thread:no-backup"), "local-only");
        yield* git(["push", "backup", "feature"]);
        assert.equal(yield* parkBothWays("thread:backup"), "remote");
      }),
    ),
  );

  it.effect("parks a commit the default branch received after the last fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, elsewhere } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        yield* elsewhere([
          ["merge", "--no-ff", "-m", "land", "origin/feature"],
          ["push", "origin", "main", ":feature"],
        ]);
        assert.equal(yield* parkBothWays("thread:delivered"), "remote");
      }),
    ),
  );

  it.effect("does not take a remote branch deleted since the last fetch for a copy", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, elsewhere, tip } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        yield* elsewhere([["push", "origin", ":feature"]]);
        assert.equal(yield* git(["rev-parse", "refs/remotes/origin/feature"]), tip);
        assert.equal(yield* parkBothWays("thread:deleted"), "local-only");
      }),
    ),
  );

  it.effect("does not take a remote branch overwritten since the last fetch for a copy", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, elsewhere, tip } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        yield* elsewhere([
          ["switch", "feature"],
          ["reset", "--hard", "origin/main"],
          ["commit", "--allow-empty", "-m", "other work"],
          ["push", "--force", "origin", "feature"],
        ]);
        assert.equal(yield* git(["rev-parse", "refs/remotes/origin/feature"]), tip);
        assert.equal(yield* parkBothWays("thread:overwritten"), "local-only");
      }),
    ),
  );

  it.effect("counts neither a tag nor a longer ref that ends in the branch's name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature:refs/tags/feature"]);
        assert.equal(yield* parkBothWays("thread:tag"), "local-only");
        yield* git(["push", "origin", "feature", "main:refs/heads/z/refs/heads/feature"]);
        yield* git(["update-ref", "-d", "refs/remotes/origin/feature"]);
        assert.equal(yield* parkBothWays("thread:longer-ref"), "remote");
      }),
    ),
  );

  it.effect("compares the real commits, not what a replacement makes of them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, elsewhere, tip } = yield* repoWithOrigin;
        yield* elsewhere([
          ["commit", "--allow-empty", "-m", "other work"],
          ["push", "origin", "main"],
        ]);
        yield* git(["fetch", "origin"]);
        yield* git(["replace", "--graft", "origin/main", tip]);
        assert.equal(yield* git(["merge-base", "origin/main", tip]), tip);
        assert.equal(yield* parkBothWays("thread:grafted"), "local-only");
      }),
    ),
  );

  it.effect("parks a branch whose newer commits point at a submodule nobody can fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, commit, parked, input, elsewhere, origin, fileSystem } = yield* repoWithOrigin;
        const library = `${origin}-library`;
        yield* git(["init", "-b", "main", library]);
        yield* git(
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "library"],
          library,
        );
        yield* git(["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"]);
        yield* commit("use the library");
        yield* git(["push", "origin", "feature"]);
        yield* elsewhere([
          ["switch", "feature"],
          ["update-index", "--cacheinfo", `160000,${"1".repeat(40)},lib`],
          ["commit", "-m", "newer library"],
          ["push", "origin", "feature"],
        ]);
        yield* fileSystem.remove(library, { recursive: true });
        const result = yield* parked.park({ ...input("thread:submodule"), branch: "feature" });
        assert.equal(result.status === "parked" ? result.recovery : result.detail, "remote");
      }),
    ),
  );

  it.effect("keeps a remote's credentials out of the reason a chat is held", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input } = yield* repoWithOrigin;
        const url = "https://someone:secret-token@127.0.0.1:1/repo.git";
        yield* git(["remote", "set-url", "origin", url]);
        const result = yield* parked.park({ ...input("thread:credentials"), branch: "feature" });
        assert.equal(result.status === "held" ? result.reason : null, "recovery-unknown");
        assert.notInclude(JSON.stringify(result), "secret-token");
      }),
    ),
  );

  it.effect("leaves a remote it could not connect to alone for ten minutes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, origin } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        yield* git(["remote", "set-url", "origin", "https://127.0.0.1:1/repo.git"]);
        assert.equal(yield* parkBothWays("thread:unreachable"), "recovery-unknown");
        yield* git(["remote", "set-url", "origin", origin]);
        assert.equal(yield* parkBothWays("thread:resting"), "recovery-unknown");
        yield* TestClock.adjust("10 minutes");
        assert.equal(yield* parkBothWays("thread:asked-again"), "remote");
      }),
    ),
  );

  it.effect("holds, without calling the work local, when a remote cannot be read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parkBothWays, origin } = yield* repoWithOrigin;
        yield* git(["push", "origin", "feature"]);
        yield* git(["remote", "set-url", "origin", `${origin}-gone`]);
        assert.equal(yield* parkBothWays("thread:unreadable"), "recovery-unknown");

        // Another remote's answer still counts, and one that holds nothing settles nothing.
        yield* git(["remote", "add", "backup", origin]);
        assert.equal(yield* parkBothWays("thread:one-unreadable"), "recovery-unknown");
        yield* git(["fetch", "backup"]);
        assert.equal(yield* parkBothWays("thread:one-readable"), "remote");
      }),
    ),
  );

  it.effect("holds a branch tip the repository does not have", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, cwd } = yield* repo;
        const result = yield* parked.parkBranchTip({
          threadId: "thread:missing",
          repositoryPath: cwd,
          branch: "feature",
          sha: "0".repeat(40),
        });
        assert.equal(result.status === "held" ? result.reason : null, "ref-failed");
      }),
    ),
  );
});
