// @effect-diagnostics nodeBuiltinImport:off - the Git version probe runs synchronously at load.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { afterAll } from "vite-plus/test";

export const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});
export const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// As a pipe delivers it, with characters cut in two between reads.
function* inPieces(text: string) {
  const bytes = new TextEncoder().encode(text);
  for (let start = 0; start < bytes.length; start += 65_535)
    yield bytes.subarray(start, start + 65_535);
}

export const makeFailedGitHandle = (stderr: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.fromIterable(inPieces(stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

class HeldIndexRefreshMissedError extends Schema.TaggedError<HeldIndexRefreshMissedError>()(
  "HeldIndexRefreshMissedError",
  { message: Schema.String },
) {}

// The wall clock stands still at the call's start, as under a TestClock; timers keep the caller's.
const standingClock = (clock: Clock.Clock): Clock.Clock => {
  const millis = clock.currentTimeMillisUnsafe();
  const nanos = clock.currentTimeNanosUnsafe();
  return {
    currentTimeMillisUnsafe: () => millis,
    currentTimeMillis: Effect.succeed(millis),
    currentTimeNanosUnsafe: () => nanos,
    currentTimeNanos: Effect.succeed(nanos),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => clock.monotonicTimeNanosUnsafe()),
    sleep: (duration) => clock.sleep(duration),
  };
};

// New checkouts always refresh their index in the background: each index is stamped in the second
// createWorktree starts in, and its wall clock stops there. The refresh stops before its copy until
// `copyAllowed`, then holds the copy in the admin folder until `finish`. `atCopy` and `copied` wait
// for those points, and fail naming the point if the first checkout's refresh ends before it.
export const makeDriverHoldingIndexRefresh = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const reachedCopy = yield* Deferred.make<void>();
  const copyAllowed = yield* Deferred.make<void>();
  const reachedCopied = yield* Deferred.make<void>();
  const finish = yield* Deferred.make<void>();
  const stamps = new Map<string, Date>();
  let admin: string | undefined;
  const isCheckoutIndex = (file: string) =>
    pathService.basename(file) === "index" &&
    pathService.basename(pathService.dirname(pathService.dirname(file))) === "worktrees";
  const stamp = (file: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      let mtime = stamps.get(file);
      if (!mtime) {
        admin ??= pathService.dirname(file);
        stamps.set(
          file,
          (mtime = DateTime.toDateUtc(DateTime.makeUnsafe(Math.floor(now / 1_000) * 1_000))),
        );
      }
      return mtime;
    });
  const held: FileSystem.FileSystem = {
    ...fileSystem,
    stat: (file) =>
      isCheckoutIndex(file)
        ? Effect.gen(function* () {
            const info = yield* fileSystem.stat(file);
            return { ...info, mtime: Option.some(yield* stamp(file)) };
          })
        : fileSystem.stat(file),
    copyFile: (from, to) =>
      to.endsWith(".t3-refresh")
        ? Deferred.succeed(reachedCopy, undefined).pipe(
            Effect.andThen(Deferred.await(copyAllowed)),
            Effect.andThen(fileSystem.copyFile(from, to)),
            Effect.andThen(Deferred.succeed(reachedCopied, undefined)),
            Effect.andThen(Deferred.await(finish)),
          )
        : fileSystem.copyFile(from, to),
  };
  const core = yield* makeGitVcsDriverCore().pipe(
    Effect.provideService(FileSystem.FileSystem, held),
  );
  const driver = GitVcsDriver.GitVcsDriver.of({
    ...core,
    createWorktree: (input, options) =>
      Effect.clockWith((clock) =>
        core
          .createWorktree(input, options)
          .pipe(Effect.provideService(Clock.Clock, standingClock(clock))),
      ),
  });
  const reach = (milestone: Deferred.Deferred<void>, point: string) =>
    Effect.suspend(() =>
      admin === undefined
        ? Effect.fail(
            new HeldIndexRefreshMissedError({
              message: `No new checkout's index was refreshed before ${point}.`,
            }),
          )
        : Effect.raceFirst(
            Deferred.await(milestone).pipe(Effect.as(undefined)),
            Effect.map(driver.awaitWorktreeIndexRefresh(admin), (waited) =>
              waited
                ? `The background index refresh ended before ${point}.`
                : `No background index refresh was pending before ${point}: the checkout's index was refreshed in the foreground, or its refresh had already ended.`,
            ),
          ).pipe(
            Effect.flatMap((missed) =>
              missed === undefined
                ? Effect.void
                : Effect.fail(new HeldIndexRefreshMissedError({ message: missed })),
            ),
          ),
    );
  return {
    driver,
    atCopy: reach(reachedCopy, "its copy"),
    copyAllowed,
    copied: reach(reachedCopied, "the end of its copy"),
    finish,
  };
});

export const makeNonRepositoryHandle = () => makeFailedGitHandle("fatal: not a git repository");

export function collectWarnings() {
  const warnings: Array<unknown> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return { logger, warnings };
}

/** For a fake that stands in for Git: its trace, or else that of a run that started no hook. */
export const writeTrace = (
  command: ChildProcess.StandardCommand,
  events = '{"event":"atexit","sid":"own","code":128}\n',
) => {
  const file = command.options.env?.GIT_TRACE2_EVENT;
  if (typeof file === "string") NodeFS.writeFileSync(file, events);
};

export const unreadableConfigMessage =
  "fatal: unknown error occurred while reading the configuration files";

/** Writes a hook that ends as Git does when it cannot read its config, words and exit code alike. */
export const writeHookDyingLikeGit = (file: string) =>
  NodeFS.writeFileSync(file, `#!/bin/sh\necho '${unreadableConfigMessage}' >&2\nexit 128\n`, {
    mode: 0o755,
  });

export const makeUnreadableConfigHandle = () => makeFailedGitHandle(`${unreadableConfigMessage}\n`);

export const makeFailedHandle = (stderr: string) =>
  ChildProcessSpawner.makeHandle({
    ...makeNonRepositoryHandle(),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    stderr: Stream.encodeText(Stream.make(stderr)),
  });

export const makeSuccessfulHandle = (stdout: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

// Releases the lock as soon as a matching git command fails on it, before the driver retries.
export const makeDriverReleasingLock = (
  matches: (args: ReadonlyArray<string>) => boolean,
  lockPath: string,
) =>
  Effect.gen(function* () {
    const failures = yield* Ref.make(0);
    const fileSystem = yield* FileSystem.FileSystem;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const handle = yield* delegate.spawn(command);
        if (!ChildProcess.isStandardCommand(command) || !matches(command.args.map(String)))
          return handle;
        return ChildProcessSpawner.makeHandle({
          ...handle,
          exitCode: handle.exitCode.pipe(
            Effect.tap((exitCode) =>
              exitCode === 0
                ? Effect.void
                : Ref.update(failures, (count) => count + 1).pipe(
                    Effect.andThen(fileSystem.remove(lockPath, { force: true })),
                    Effect.orDie,
                  ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    return { driver, failures };
  });

// Call right after creating a temp dir in a suite whose driver outlives the test. Scopes close
// newest first, so this runs before the dir is removed, which a checkout's background index
// refresh writing into its admin folder below would otherwise race.
export const awaitIndexRefreshesBeforeRemoval = (directory: string) =>
  Effect.flatMap(Effect.serviceOption(GitVcsDriver.GitVcsDriver), (driver) =>
    Option.isSome(driver)
      ? Effect.addFinalizer(() =>
          driver.value.awaitWorktreeIndexRefresh(directory).pipe(Effect.asVoid, Effect.orDie),
        )
      : Effect.void,
  );

// Runs a test's own Git command. The server's removal waits for the checkout's background index
// refresh; a plain `git worktree remove` does not, and fails when the refresh adds a file to the
// folder it is deleting.
export const executeTestGit = (
  driver: Pick<GitVcsDriver.GitVcsDriver["Service"], "awaitWorktreeIndexRefresh" | "execute">,
  input: GitVcsDriver.ExecuteGitInput,
) =>
  (input.args[0] === "worktree" && input.args[1] === "remove"
    ? driver.awaitWorktreeIndexRefresh(input.cwd)
    : Effect.void
  ).pipe(Effect.andThen(driver.execute(input)));

export const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix }),
    );
    yield* awaitIndexRefreshesBeforeRemoval(directory);
    return directory;
  });

export const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

export const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* executeTestGit(driver, {
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

// Each test copies the suite's initial commit, including its private refs, index and hooks.
const seedScope = Scope.makeUnsafe();
afterAll(() => Effect.runPromise(Scope.close(seedScope, Exit.void)));

export const commitInitialRepo = (cwd: string, initArgs: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    yield* git(cwd, ["init", ...initArgs]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    // Newer Git detaches auto-maintenance after commit; its lock file would race the copy.
    yield* git(cwd, ["config", "maintenance.auto", "false"]);
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "README.md"]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
    return { initialBranch: yield* git(cwd, ["branch", "--show-current"]) };
  });

const seedRepository = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const directory = yield* makeTmpDir("git-vcs-seed-");
      const { initialBranch } = yield* commitInitialRepo(directory);
      return { directory, initialBranch };
    }).pipe(Effect.provide(layerTest), Scope.provide(seedScope)),
  ),
);

export const initRepoWithCommit = (cwd: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    if ((yield* fileSystem.exists(cwd)) && (yield* fileSystem.readDirectory(cwd)).length > 0)
      return yield* commitInitialRepo(cwd);
    const seed = yield* seedRepository;
    yield* fileSystem.copy(seed.directory, cwd);
    return { initialBranch: seed.initialBranch };
  });

const [, gitMajor, gitMinor] =
  /(\d+)\.(\d+)/u.exec(NodeChildProcess.execFileSync("git", ["--version"], { encoding: "utf8" })) ??
  [];
export const gitHasReftable =
  Number(gitMajor) > 2 || (Number(gitMajor) === 2 && Number(gitMinor) >= 45);
export const gitHasAttrSource =
  Number(gitMajor) > 2 || (Number(gitMajor) === 2 && Number(gitMinor) >= 40);

export const gitHasMonitor = NodeChildProcess.execFileSync("git", ["version", "--build-options"], {
  encoding: "utf8",
}).includes("fsmonitor--daemon");

export const gitWithStdin = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin: string,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
    driver.execute({ operation: "GitVcsDriver.test.git", cwd, args, stdin, timeoutMs: 10_000 }),
  ).pipe(Effect.map((result) => result.stdout.trim()));

// Git blocks file submodule transports (CVE-2022-39253) despite repo config; local fixtures need env permission.
export const withGitFileProtocol = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(HostProcess.Environment, (env) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...env, GIT_ALLOW_PROTOCOL: "file" }),
    ),
  );
