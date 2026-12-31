import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessExitError, VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as AzureDevOpsDriver from "@t3tools/source-control-azure-devops/server/driver";
import { probeSourceControlProvider } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "./VcsProcess.ts";

const encodeExitError = Schema.encodeEffect(Schema.fromJsonString(VcsProcessExitError));

const run = (input: VcsProcess.VcsProcessInput) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    return yield* process.run(input);
  });

const layerLive = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));

const provideLive = <A, E, R>(effect: Effect.Effect<A, E, R | VcsProcess.VcsProcess>) =>
  effect.pipe(Effect.provide(layerLive));

const baseInput = {
  operation: "test.process-boundary",
  command: "git",
  args: ["status", "--short"],
  cwd: "/workspace",
} satisfies VcsProcess.VcsProcessInput;

const captureProcessResult = (
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  VcsProcess.make.pipe(
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({ run: () => result }),
    ),
    Effect.flatMap((service) => service.run(baseInput)),
    Effect.flip,
  );

/** A process runner whose runs hold until `gate` opens, counting how many are alive at once. */
const gatedRunner = Effect.gen(function* () {
  const gate = yield* Deferred.make<void>();
  const starts = yield* Queue.unbounded<number>();
  const active = yield* Ref.make(0);
  const peak = yield* Ref.make(0);
  const total = yield* Ref.make(0);
  const runner = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(active, (held) => held + 1);
        yield* Ref.update(peak, (held) => Math.max(held, count));
        yield* Ref.update(total, (held) => held + 1);
        yield* Queue.offer(starts, count);
        yield* Deferred.await(gate);
        return {
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }).pipe(Effect.ensuring(Ref.update(active, (count) => count - 1))),
  });
  /** Waits for `limit` runs to start, then checks that no other run started beside them. */
  const settle = (limit: number) =>
    Effect.gen(function* () {
      yield* Effect.all(Array.from({ length: limit }, () => Queue.take(starts)));
      yield* Effect.yieldNow;
      expect(yield* Queue.size(starts)).toBe(0);
    });
  return { runner, gate, peak, total, settle };
});

describe("VcsProcess.run", () => {
  it.effect("explains a locked Git index and allows restore after the lock is released", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-index-lock-" });
      const git = (args: readonly string[]) =>
        run({ operation: "test.checkpoint.restore", command: "git", cwd, args });
      yield* git(["init"]);
      const file = path.join(cwd, "README.md");
      yield* fs.writeFileString(file, "before\n");
      yield* git(["add", "README.md"]);
      yield* git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      yield* fs.writeFileString(file, "after\n");
      const lock = path.join(cwd, ".git", "index.lock");
      yield* fs.writeFileString(lock, "held by another process\n");
      const restore = ["restore", "--source=HEAD", "--worktree", "--staged", "--", "README.md"];

      const error = yield* Effect.flip(git(restore));
      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        exitCode: 128,
        failureKind: "command-failed",
        detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
      });
      expect(error.message).not.toContain("index.lock");
      expect(yield* fs.readFileString(file)).toBe("after\n");
      expect(yield* fs.readFileString(lock)).toBe("held by another process\n");

      yield* fs.remove(lock);
      yield* git(restore);
      expect(yield* fs.readFileString(file)).toBe("before\n");
    }).pipe(provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': File exists",
      retryable: true,
      detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
    },
    {
      stderr: "fatal: Unable to create 'C:\\private\\repo\\.git\\index.lock': File exists.",
      retryable: true,
      detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
    },
    {
      stderr: "fatal: Unable to create '/private/repo/.git/config.lock': File exists.",
      retryable: true,
    },
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': Permission denied",
      retryable: false,
    },
    { stderr: 'error: open("/private/repo/file"): No such file or directory', retryable: true },
    {
      stderr: "fatal: unable to stat '/private/repo/file': No such file or directory",
      retryable: true,
    },
    { stderr: 'error: open("/private/repo/file"): Permission denied', retryable: false },
    {
      stderr: "error: '/private/repo/child/' does not have a commit checked out",
      retryable: false,
    },
    { stderr: "fatal: index file corrupt", retryable: false },
  ])(
    "classifies Git exit retryability and safe detail without retaining stderr: $stderr",
    ({ stderr, retryable, detail = "Process exited with a non-zero status." }) =>
      Effect.gen(function* () {
        const error = yield* captureProcessResult(
          Effect.succeed({
            stdout: "",
            stderr,
            code: ChildProcessSpawner.ExitCode(128),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
        );
        assert.instanceOf(error, VcsProcessExitError);
        expect(error.retryable === true).toBe(retryable);
        expect(error.detail).toBe(detail);
        const encoded = yield* encodeExitError(error);
        expect(encoded).not.toContain("private");
      }),
  );

  // Without LANG, macOS Git follows the system language, as in an app launched from Finder.
  it.effect("reads Git failures in English when Git would follow the system language", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                attempts += 1;
                return {
                  stdout: "",
                  stderr:
                    attempts % 2 === 0
                      ? ""
                      : input.env?.LANGUAGE === "C"
                        ? "fatal: Unable to create '/private/repo/.git/index.lock': File exists.\n"
                        : "致命錯誤: 無法建立「/private/repo/.git/index.lock」：File exists。\n",
                  code: ChildProcessSpawner.ExitCode(attempts % 2 === 0 ? 0 : 128),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const capture = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["add", "--all"],
        })
        .pipe(Effect.exit);
      expect(Exit.isSuccess(capture)).toBe(true);
      expect(attempts).toBe(2);

      attempts = 0;
      const error = yield* Effect.flip(service.run(baseInput));
      assert.instanceOf(error, VcsProcessExitError);
      expect(error.detail).toBe(VcsProcess.GIT_INDEX_LOCKED_DETAIL);
    }),
  );

  it.effect.each([
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock'",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    { stderr: "fatal: Operation not supported", fsyncMethods: ["fsync"] },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock': Input/output error",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
      fallbackFails: true,
    },
    {
      platform: "linux",
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      operation: baseInput.operation,
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/bulk_fsync_Pseg66': Operation not supported",
      fsyncMethods: ["batch", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock'",
      fsyncMethods: ["batch", "writeout-only"],
    },
  ] as const)(
    "falls back to writeout-only only for unsupported flushes on macOS ($fsyncMethods): $stderr",
    ({ stderr, fsyncMethods, ...scenario }) =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const service = yield* VcsProcess.make.pipe(
          Effect.provideService(
            HostProcess.Platform,
            "platform" in scenario ? scenario.platform : "darwin",
          ),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                seen.push(input.args);
                const failed =
                  input.args.includes(`core.fsyncMethod=${fsyncMethods[0]}`) ||
                  ("fallbackFails" in scenario && scenario.fallbackFails);
                return {
                  stdout: "",
                  stderr: failed ? stderr : "",
                  code: ChildProcessSpawner.ExitCode(failed ? 128 : 0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        );
        const exit = yield* service
          .run({
            ...baseInput,
            operation:
              "operation" in scenario
                ? scenario.operation
                : VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
            args: [
              "-c",
              "core.fsync=objects,reference",
              "-c",
              ...(fsyncMethods[0] === "batch" ? ["core.fsyncMethod=fsync", "-c"] : []),
              `core.fsyncMethod=${fsyncMethods[0]}`,
              "add",
            ],
          })
          .pipe(Effect.exit);
        expect(seen).toEqual(
          fsyncMethods.map((method) => [
            "-c",
            "core.fsync=objects,reference",
            "-c",
            ...(fsyncMethods[0] === "batch"
              ? [`core.fsyncMethod=${method === "batch" ? "fsync" : method}`, "-c"]
              : []),
            `core.fsyncMethod=${method}`,
            "add",
          ]),
        );
        expect(Exit.isSuccess(exit)).toBe(
          fsyncMethods.length === 2 && !("fallbackFails" in scenario && scenario.fallbackFails),
        );
        if (Exit.isFailure(exit)) {
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "VcsProcessExitError", exitCode: 128 },
          });
        }
      }),
  );

  it.effect("bounds a burst of processes that share a concurrency key", () =>
    Effect.gen(function* () {
      const runner = yield* gatedRunner;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner.runner),
      );

      const burst = yield* Effect.all(
        Array.from({ length: 32 }, (_, index) =>
          service.run({
            operation: `synthetic.cli.${index}`,
            command: "host-cli",
            args: ["api", "user"],
            cwd: "/workspace",
            concurrency: { key: "host-cli", limit: 4 },
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);

      yield* runner.settle(4);
      expect(yield* Ref.get(runner.peak)).toBe(4);

      yield* Deferred.succeed(runner.gate, undefined);
      yield* Fiber.join(burst);
      expect(yield* Ref.get(runner.total)).toBe(32);
      expect(yield* Ref.get(runner.peak)).toBe(4);
    }),
  );

  it.effect("ends a queued run at its total deadline without starting it later", () =>
    Effect.gen(function* () {
      const runner = yield* gatedRunner;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner.runner),
      );
      const warnings: Array<unknown> = [];
      const spans: Array<Tracer.NativeSpan> = [];
      const telemetryLayer = Layer.mergeAll(
        Logger.layer([Logger.make((entry) => warnings.push(entry.message))], {
          mergeWithExisting: false,
        }),
        Layer.succeed(
          Tracer.Tracer,
          Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          }),
        ),
      );
      const input = {
        operation: "synthetic.cli",
        command: "C:\\Users\\alice\\az\\host-cli.exe",
        args: ["secret-argument"],
        cwd: "/workspace",
        concurrency: { key: "host-cli", limit: 1 },
      };
      const held = yield* service.run(input).pipe(Effect.forkChild);
      yield* runner.settle(1);
      const patient = yield* service
        .run(input)
        .pipe(Effect.provide(telemetryLayer), Effect.forkChild);
      const bounded = yield* service
        .run({ ...input, totalTimeoutMs: 6_000 })
        .pipe(Effect.flip, Effect.provide(telemetryLayer), Effect.forkChild);
      yield* TestClock.adjust("6 seconds");

      expect(yield* Fiber.join(bounded)).toMatchObject({
        _tag: "VcsProcessTimeoutError",
        operation: "synthetic.cli",
        timeoutMs: 6_000,
      });
      expect(warnings).toEqual([
        [
          "process waited long for a free slot",
          { operation: "synthetic.cli", command: "host-cli.exe", waitMs: 6_000, admitted: false },
        ],
      ]);
      const runSpans = () => spans.filter(({ name }) => name === "VcsProcess.run");
      expect(runSpans().map((span) => span.attributes.get("vcs.queue_wait_ms"))).toContain(6_000);

      yield* Deferred.succeed(runner.gate, undefined);
      yield* Fiber.join(held);
      // A run without a deadline still waits for its turn and logs admitted: true once.
      yield* Fiber.join(patient);
      expect(yield* Ref.get(runner.total)).toBe(2);
      expect(warnings).toEqual([
        [
          "process waited long for a free slot",
          { operation: "synthetic.cli", command: "host-cli.exe", waitMs: 6_000, admitted: false },
        ],
        [
          "process waited long for a free slot",
          { operation: "synthetic.cli", command: "host-cli.exe", waitMs: 6_000, admitted: true },
        ],
      ]);
      expect(runSpans().map((span) => span.attributes.get("vcs.queue_wait_ms"))).toEqual([
        6_000, 6_000,
      ]);
    }),
  );

  it.effect("counts the run itself against the total deadline", () =>
    Effect.gen(function* () {
      const runner = yield* gatedRunner;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner.runner),
      );
      const started = yield* service
        .run({ ...baseInput, totalTimeoutMs: 1_000 })
        .pipe(Effect.flip, Effect.forkChild);
      yield* runner.settle(1);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(started))._tag).toBe("VcsProcessTimeoutError");
    }),
  );

  it.effect("keeps every az run the server starts to two at a time, discovery included", () =>
    Effect.gen(function* () {
      const runner = yield* gatedRunner;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner.runner),
      );
      const process = { run: service.run };
      const azure = yield* AzureDevOpsDriver.driver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            TestSourceControlHost.layer({ process }),
            SourceControlRateLimit.layer,
            FetchHttpClient.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );

      const lookups = Array.from({ length: 24 }, (_, index) =>
        azure.sourceControl.listChangeRequests({
          cwd: "/workspace",
          context: {
            provider: {
              kind: SourceControlProviderKind.make("azure-devops"),
              name: "Azure DevOps",
              baseUrl: "https://dev.azure.com",
            },
            remoteName: "origin",
            remoteUrl: "https://dev.azure.com/org/proj/_git/repo",
          },
          headSelector: `cs/run-${index}`,
          state: "all",
          limit: 20,
        }),
      );
      const probes = Array.from({ length: 4 }, () =>
        probeSourceControlProvider({ spec: azure.discovery, process, cwd: "/workspace" }),
      );
      const burst = yield* Effect.all([...lookups, ...probes], { concurrency: "unbounded" }).pipe(
        Effect.forkChild,
      );

      yield* runner.settle(2);
      expect(yield* Ref.get(runner.peak)).toBe(2);

      yield* Deferred.succeed(runner.gate, undefined);
      yield* Fiber.join(burst);
      expect(yield* Ref.get(runner.total)).toBe(24 + 4 * 2);
      expect(yield* Ref.get(runner.peak)).toBe(2);
    }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );

  it.effect("starts an az run outside background work while background lookups wait", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const started = yield* Queue.unbounded<string>();
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Queue.offer(started, input.args.join(" ")).pipe(
                Effect.andThen(Deferred.await(gate)),
                Effect.as({
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
              ),
          }),
        ),
      );
      const process = { run: service.run };
      const azure = yield* AzureDevOpsDriver.driver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            TestSourceControlHost.layer({ process }),
            SourceControlRateLimit.layer,
            FetchHttpClient.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      const lookup = (branch: string) =>
        azure.sourceControl.listChangeRequests({
          cwd: "/workspace",
          context: {
            provider: {
              kind: SourceControlProviderKind.make("azure-devops"),
              name: "Azure DevOps",
              baseUrl: "https://dev.azure.com",
            },
            remoteName: "origin",
            remoteUrl: "https://dev.azure.com/org/proj/_git/repo",
          },
          headSelector: branch,
          state: "all",
          limit: 20,
        });
      const background = yield* Effect.all(
        Array.from({ length: 12 }, (_, index) => lookup(`background-${index}`)),
        { concurrency: "unbounded" },
      ).pipe(Effect.provideService(VcsProcess.Background, true), Effect.forkChild);
      yield* Queue.take(started);
      yield* Effect.yieldNow;
      yield* Queue.clear(started);

      const opened = yield* lookup("opened").pipe(Effect.forkChild({ startImmediately: true }));
      const next = yield* Queue.take(started).pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");

      expect(
        Option.map(yield* Fiber.join(next), (args) => args.includes("--source-branch opened ")),
        "the az run waited for background pull request lookups to free an az slot",
      ).toEqual(Option.some(true));
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(opened);
      expect(yield* Fiber.join(background)).toHaveLength(12);
    }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );

  it.effect("leaves git a slot while slow forge CLI processes are running", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.gen(function* () {
                if (input.command !== "git") yield* Deferred.await(gate);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const forgeRuns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        service
          .run({
            operation: "synthetic.forge.listChangeRequests",
            command: "tea",
            args: ["pulls", "list"],
            cwd: "/workspace",
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      const checkpoint = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["rev-parse", "HEAD"],
        })
        .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");

      const gitResult = yield* Fiber.join(checkpoint);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.joinAll(forgeRuns);
      expect(
        Option.isSome(gitResult),
        "git waited behind forge CLI runs that held every VCS process slot",
      ).toBe(true);
    }),
  );

  it.effect("keeps git from opening a folder laid out as a bare repository", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vcs-bare-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "objects", "info"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cwd, "refs", "heads"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(
        path.join(cwd, "config"),
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
      );

      const result = yield* run({
        operation: "test.bare-repository",
        command: "git",
        args: ["status"],
        cwd,
        allowNonZeroExit: true,
      });

      expect(result.exitCode).not.toBe(0);
      expect(yield* fileSystem.exists(path.join(cwd, "fsmonitor-runs"))).toBe(false);
    }).pipe(Effect.scoped, provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      name: "Git out of processes",
      command: "git",
      stderr: "error: cannot fork() for git: Resource temporarily unavailable",
      fails: true,
    },
    {
      name: "Git out of open files",
      command: "git",
      stderr:
        "warning: unable to access '.git/config': Too many open files\nfatal: not a git repository",
      fails: true,
    },
    {
      name: "Git's own answer",
      command: "git",
      stderr: "fatal: not a git repository",
      fails: false,
    },
    {
      name: "a name the caller sent",
      command: "git",
      args: ["for-each-ref", "--contains", "foo: Cannot allocate memory"],
      stderr: "error: malformed object name foo: Cannot allocate memory",
      fails: false,
    },
    {
      name: "another program's output",
      command: "gh",
      stderr: "error: open: Too many open files",
      fails: false,
    },
  ])(
    "fails a caller that accepts a non-zero exit only for $name",
    ({ command, args, stderr, fails }) =>
      Effect.gen(function* () {
        const process = yield* VcsProcess.make.pipe(
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: () =>
                Effect.succeed({
                  stdout: "",
                  stderr,
                  code: ChildProcessSpawner.ExitCode(128),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
            }),
          ),
        );
        const accepting = process.run({
          ...baseInput,
          command,
          args: args ?? baseInput.args,
          allowNonZeroExit: true,
        });
        if (!fails) {
          assert.strictEqual((yield* accepting).exitCode, 128);
          return;
        }
        const error = yield* Effect.flip(accepting);
        assert.deepInclude(error, {
          _tag: "VcsProcessExitError",
          exitCode: 128,
          hostExhausted: true,
          detail: "This computer is out of processes, open files or memory.",
        });
      }),
  );

  it.effect("classifies authentication failures without retaining stderr", () =>
    Effect.gen(function* () {
      const secretStderr = "authentication failed for token super-secret-token";
      const error = yield* run({
        operation: "test.authentication",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", secretStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        operation: "test.authentication",
        command: "node",
        exitCode: 1,
        detail: "Authentication failed.",
        failureKind: "authentication",
        stderrLength: secretStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(secretStderr);
      expect(error.message).not.toContain("super-secret-token");
    }).pipe(provideLive),
  );

  it.effect("classifies API rate limits without retaining provider stderr", () =>
    Effect.gen(function* () {
      const providerStderr =
        "GraphQL: API rate limit already exceeded for user ID 51714798 and token secret-value.";
      const error = yield* run({
        operation: "test.rate-limit",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", providerStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        command: "node",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
        stderrLength: providerStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(providerStderr);
      expect(error.message).not.toContain("secret-value");
    }).pipe(provideLive),
  );

  it.effect("reads a failure with the command's own classifier and names it in its terms", () =>
    Effect.gen(function* () {
      const fail = (input: Partial<VcsProcess.VcsProcessInput>) =>
        run({
          operation: "test.classify",
          command: "node",
          args: ["-e", "process.stderr.write('HTTP 404: 404 Not Found'); process.exit(1)"],
          cwd: process.cwd(),
          ...input,
        }).pipe(Effect.flip);

      expect(yield* fail({})).toMatchObject({
        failureKind: "command-failed",
        detail: "Process exited with a non-zero status.",
      });
      expect(
        yield* fail({
          classifyFailure: (stderr) => (stderr.includes("404") ? "not-found" : null),
          notFoundDetail: "Merge request not found.",
        }),
      ).toMatchObject({ failureKind: "not-found", detail: "Merge request not found." });
    }).pipe(provideLive),
  );

  it.effect("retains spawn causes without exposing process arguments in the error message", () =>
    Effect.gen(function* () {
      const secretArgument = "--token=super-secret-token";
      const error = yield* run({
        operation: "test.spawn",
        command: "definitely-not-a-t3code-executable",
        args: [secretArgument],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessSpawnError);
      expect(error).toMatchObject({
        operation: "test.spawn",
        command: "definitely-not-a-t3code-executable",
        argumentCount: 1,
      });
      expect(error).toHaveProperty("cause");
      expect(error.message).not.toContain(secretArgument);
    }).pipe(provideLive),
  );

  it.effect("truncates output and appends the marker when requested", () =>
    Effect.gen(function* () {
      const result = yield* run({
        operation: "test.truncate-marker",
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(2048))"],
        cwd: process.cwd(),
        maxOutputBytes: 128,
        appendTruncationMarker: true,
      });

      expect(result.stdoutTruncated).toBe(true);
      expect(result.stdout).toContain("[truncated]");
      expect(result.stderrTruncated).toBe(false);
    }).pipe(provideLive),
  );

  it.effect("fails with measured byte counts when output must not be truncated", () =>
    Effect.gen(function* () {
      const error = yield* run({
        operation: "test.output-limit",
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(2048))"],
        cwd: yield* HostProcess.WorkingDirectory,
        maxOutputBytes: 128,
        outputMode: "error",
      }).pipe(Effect.flip);

      assert(error._tag === "VcsProcessOutputLimitError");
      expect(error.stream).toBe("stdout");
      expect(error.maxBytes).toBe(128);
      expect(error.observedBytes).toBeGreaterThan(error.maxBytes);
    }).pipe(provideLive),
  );

  it.effect("streams all stdout bytes beyond the buffered output cap", () =>
    Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      const result = yield* run({
        operation: "test.stream-output",
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(131072) + '\\0S final\\0')"],
        cwd: process.cwd(),
        maxOutputBytes: 8,
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });

      expect(result.stdout).toBe("xxxxxxxx");
      expect(result.stdoutTruncated).toBe(true);
      expect(Buffer.concat(chunks).toString()).toBe("x".repeat(131072) + "\0S final\0");
    }).pipe(provideLive),
  );
});
