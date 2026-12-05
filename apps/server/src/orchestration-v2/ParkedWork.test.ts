import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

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

const repo = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const parked = yield* ParkedWork.ParkedWork;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-parked-repo-" });
  const git = (args: ReadonlyArray<string>, dir = cwd) =>
    driver
      .execute({
        operation: "test.parked",
        cwd: dir,
        args: dir === cwd ? [...args] : ["--git-dir", dir, ...args],
      })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const identity = ["-c", "user.email=t@t", "-c", "user.name=t"];
  yield* git(["init", "-b", "main"]);
  yield* fileSystem.writeFileString(`${cwd}/a.txt`, "a");
  yield* git(["add", "a.txt"]);
  yield* git([...identity, "commit", "-m", "a"]);
  const input = (handoffCommand: string | null = null) => ({
    threadId: "thread:one",
    projectId: "project-one",
    title: "Implement AB#1",
    worktreePath: cwd,
    branch: "main",
    activityAtMs: 1_700_000_000_000,
    handoffCommand,
    stillIdle: Effect.succeed(true),
  });
  return { cwd, git, fileSystem, parked, input, stateDir: config.stateDir, identity };
});

it.layer(layer)("ParkedWork", (it) => {
  it.effect("parks a clean worktree's commits and verifies the ref in the mirror", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, identity, cwd, fileSystem } = yield* repo;
        yield* fileSystem.writeFileString(`${cwd}/b.txt`, "b");
        yield* git(["add", "b.txt"]);
        yield* git([...identity, "commit", "-m", "b"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        const result = yield* parked.park(input());
        assert.deepEqual(result.status === "held" ? result : null, null);
        if (result.status !== "parked") return;
        assert.equal(result.sha, head);
        assert.isFalse(result.dirty);
        assert.equal(result.handoff, "not-configured");
        assert.match(result.ref, /^refs\/heads\/parked\/thread-one\/[0-9a-f]{12}$/);
      }),
    ),
  );

  it.effect(
    "preserves tracked and untracked changes without touching the worktree or its index",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { git, parked, input, cwd, fileSystem, stateDir } = yield* repo;
          yield* fileSystem.writeFileString(`${cwd}/a.txt`, "changed");
          yield* fileSystem.writeFileString(`${cwd}/new.txt`, "untracked");
          yield* git(["add", "a.txt"]);
          const statusBefore = yield* git(["status", "--porcelain=v1"]);
          const result = yield* parked.park(input());
          assert.equal(result.status, "parked");
          if (result.status !== "parked") return;
          assert.isTrue(result.dirty);
          assert.notEqual(result.sha, result.headSha);
          assert.equal(yield* git(["status", "--porcelain=v1"]), statusBefore);
          const mirror = `${stateDir}/parked-work/project-one.git`;
          assert.equal(yield* git(["show", `${result.sha}:a.txt`], mirror), "changed");
          assert.equal(yield* git(["show", `${result.sha}:new.txt`], mirror), "untracked");
        }),
      ),
  );

  it.effect("parks the same commit again when retried after a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, input, cwd, fileSystem } = yield* repo;
        yield* fileSystem.writeFileString(`${cwd}/new.txt`, "untracked");
        const first = yield* parked.park(input());
        const second = yield* parked.park(input());
        assert.equal(first.status, "parked");
        assert.deepEqual(second, first);
      }),
    ),
  );

  it.effect.skipIf(isWindowsHost)(
    "holds when the tracker handoff fails, and runs it again on the retry only",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { parked, input, stateDir, fileSystem } = yield* repo;
          const marker = `${stateDir}/handoff-ran`;
          const failing = yield* parked.park(input("echo tracker down >&2; exit 3"));
          assert.equal(failing.status, "held");
          if (failing.status === "held") {
            assert.equal(failing.reason, "handoff-failed");
            assert.include(failing.detail, "tracker down");
          }
          const command = `echo "$T3_PARK_SHA $T3_PARK_BRANCH" >> "${marker}"`;
          const first = yield* parked.park(input(command));
          assert.equal(first.status, "parked");
          if (first.status === "parked") assert.equal(first.handoff, "done");
          yield* parked.park(input(command));
          const runs = (yield* fileSystem.readFileString(marker)).trim().split("\n");
          assert.lengthOf(runs, 1);
        }),
      ),
  );

  // POSIX shell fixtures; the command language is the host's on Windows.
  it.effect.skipIf(isWindowsHost)("runs the handoff without the server's other variables", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, stateDir, fileSystem } = yield* repo;
        const seen = `${stateDir}/handoff-env`;
        // Its own thread: an earlier test's receipt would mark this commit's handoff as done.
        const result = yield* parked.park({
          ...input(
            `env > "${seen}"; printf '%s %s' "$T3_PARK_SHA" "$T3_PARK_BRANCH" > "${seen}.ids"`,
          ),
          threadId: "thread:environment",
        });
        assert.equal(result.status, "parked");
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
          ...input("exit 3"),
          threadId: "thread:woke",
          stillIdle: Effect.succeed(false),
        });
        assert.equal(result.status === "held" ? result.reason : null, "wake-raced");
      }),
    ),
  );

  it.effect.skipIf(isWindowsHost)("runs no hook or content filter the repository configures", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, cwd, fileSystem, stateDir } = yield* repo;
        const ran = `${stateDir}/ran`;
        yield* git(["config", "filter.spy.clean", `touch "${ran}-filter"; cat`]);
        yield* git(["config", "filter.spy.required", "true"]);
        yield* fileSystem.writeFileString(`${cwd}/.gitattributes`, "*.txt filter=spy\n");
        yield* fileSystem.writeFileString(
          `${cwd}/.git/hooks/post-index-change`,
          `#!/bin/sh\ntouch "${ran}-hook"\n`,
        );
        yield* fileSystem.chmod(`${cwd}/.git/hooks/post-index-change`, 0o755);
        yield* fileSystem.writeFileString(`${cwd}/new.txt`, "untracked");
        const result = yield* parked.park(input());
        assert.equal(result.status, "parked");
        assert.isFalse(yield* fileSystem.exists(`${ran}-filter`), "filter ran");
        assert.isFalse(yield* fileSystem.exists(`${ran}-hook`), "hook ran");
      }),
    ),
  );

  it.effect("holds a checkout with a nested repository, whose content cannot be copied", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, identity } = yield* repo;
        yield* git(["init", "nested"]);
        yield* git(["-C", "nested", ...identity, "commit", "--allow-empty", "-m", "n"]);
        const result = yield* parked.park(input());
        assert.equal(result.status === "held" ? result.reason : null, "unrepresentable-work");
        if (result.status === "held") assert.include(result.detail, "nested Git repository");
      }),
    ),
  );

  it.effect("holds a nested repository that Git status leaves out as ignored", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { git, parked, input, identity, cwd, fileSystem } = yield* repo;
        yield* fileSystem.writeFileString(`${cwd}/.git/info/exclude`, "vendor/\n");
        yield* git(["init", "vendor/lib"]);
        yield* git(["-C", "vendor/lib", ...identity, "commit", "--allow-empty", "-m", "n"]);
        const result = yield* parked.park(input());
        assert.equal(result.status === "held" ? result.reason : null, "unrepresentable-work");
        if (result.status === "held") assert.include(result.detail, "nested Git repository");
      }),
    ),
  );

  // POSIX shell fixtures.
  it.effect.skipIf(isWindowsHost)(
    "reads a checkout's status without running what it or a submodule configures",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { git, parked, cwd, fileSystem, stateDir, identity } = yield* repo;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const ran = `${stateDir}/preflight`;
          yield* git(["init", "sub"]);
          yield* fileSystem.writeFileString(`${cwd}/sub/s.txt`, "s");
          yield* git(["-C", "sub", "add", "s.txt"]);
          yield* git(["-C", "sub", ...identity, "commit", "-m", "s"]);
          yield* git(["add", "sub"]);
          for (const dir of [".", "sub"]) {
            yield* git(["-C", dir, "config", "filter.spy.clean", `touch "${ran}-filter"; cat`]);
          }
          yield* git(["config", "core.fsmonitor", `touch "${ran}-fsmonitor"; false`]);
          yield* fileSystem.writeFileString(`${cwd}/.gitattributes`, "*.txt filter=spy\n");
          yield* fileSystem.writeFileString(`${cwd}/sub/.gitattributes`, "*.txt filter=spy\n");
          // Same size, so Git reads the content to see whether it changed.
          yield* fileSystem.writeFileString(`${cwd}/a.txt`, "b");
          yield* fileSystem.writeFileString(`${cwd}/sub/s.txt`, "t");
          yield* parked.unattended(
            cwd,
            driver.statusDetailsLocal(cwd, { includeDivergence: false, listAllChanges: true }),
          );
          assert.isFalse(yield* fileSystem.exists(`${ran}-filter`), "filter ran");
          assert.isFalse(yield* fileSystem.exists(`${ran}-fsmonitor`), "fsmonitor ran");
        }),
      ),
  );

  it.effect("holds with the git failure when the worktree cannot be read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { parked, input } = yield* repo;
        const result = yield* parked.park({ ...input(), worktreePath: "/nonexistent-t3-parked" });
        assert.equal(result.status, "held");
        if (result.status === "held") assert.equal(result.reason, "snapshot-failed");
      }),
    ),
  );
});
