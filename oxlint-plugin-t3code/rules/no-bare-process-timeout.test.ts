import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-bare-process-timeout");

const MESSAGE = /@t3tools\/shared\/processDeadline/;

describe("t3code/no-bare-process-timeout", () => {
  rule.valid(
    "allows a command under the shared deadline, also inside a longer Effect timeout",
    `
      const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { forceKillAfter: "1 second" }))
        .pipe(timeoutProcess("5 seconds"), Effect.orElseSucceed(() => ""));
      export const list = read.pipe(Effect.timeout("1 minute"));
    `,
  );

  rule.valid(
    "allows a command with no deadline beside a timeout on something else",
    `
      export const read = spawner.string(ChildProcess.make("ps", ["-ax"]));
      export const ask = http.get(url).pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.invalid(
    "reports an Effect timeout on a command",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { forceKillAfter: "1 second" }))
        .pipe(Effect.timeout("5 seconds"), Effect.orElseSucceed(() => ""));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports an Effect timeout on one use of a command whose other use has the shared deadline",
    `
      const list = spawner.string(ChildProcess.make("ps", ["-ax"], { forceKillAfter: "1 second" }));
      export const quick = list.pipe(timeoutProcess("1 second"));
      export const slow = list.pipe(Effect.timeoutOption("5 seconds"));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports an Effect timeout after a function that waits for its process",
    `
      export const readVersion = Effect.fn("readVersion")(
        function* (executable: string) {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, ["version"], { forceKillAfter: "1 second" }),
          );
          return yield* child.exitCode;
        },
        Effect.scoped,
        Effect.timeoutOption("10 seconds"),
      );
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.valid(
    "allows a shared deadline on a function that also limits one wait for its process",
    `
      export const readVersion = Effect.fn("readVersion")(
        function* (executable: string) {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, ["version"], { forceKillAfter: "1 second" }),
          );
          return yield* child.exitCode.pipe(ProcessDeadline.timeoutProcess("1 second"));
        },
        Effect.scoped,
        ProcessDeadline.timeoutProcessOption("10 seconds"),
      );
    `,
  );

  rule.invalid(
    "reports an Effect timeout on a function that has a shared deadline only on its wait for the exit",
    `
      export const capture = Effect.fn("capture")(
        function* (executable: string) {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, ["version"], { forceKillAfter: "1 second" }),
          );
          yield* capturePage(child.pid);
          return yield* child.exitCode.pipe(timeoutProcess("1 second"));
        },
        Effect.scoped,
        Effect.timeoutOption("10 seconds"),
      );
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports an Effect timeout on a command that spawnAndCollect runs",
    `
      export const history = spawnAndCollect("node", ChildProcess.make("node", ["worker"])).pipe(
        Effect.timeout("30 seconds"),
      );
    `,
    (output) => {
      assert.match(output, MESSAGE);
      assert.equal(output.match(/no-bare-process-timeout/g)?.length, 1);
    },
  );

  rule.invalid(
    "reports an Effect timeout on a call of a function that runs a resolved command",
    `
      const runCli = Effect.fn("runCli")(function* (args: ReadonlyArray<string>) {
        const command = makeResolvedCommand(yield* resolveSpawnCommand("codex", args), { env });
        return yield* spawnAndCollect("codex", command);
      });
      export const version = runCli(["--version"]).pipe(Effect.timeoutOption("4 seconds"));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports an Effect timeout on a resolved command the spawner runs",
    `
      export const run = Effect.fn("run")(function* (resolved: ResolvedCommand) {
        const child = yield* spawner.spawn(
          makeResolvedCommand(resolved, { forceKillAfter: "1 second" }),
        );
        return yield* child.exitCode;
      }, Effect.scoped, Effect.timeout("5 seconds"));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.valid(
    "allows a shared deadline on a command whose helper another call puts under an Effect timeout",
    `
      const withSpan = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.withSpan("op"));
      export const list = withSpan(spawnAndCollect("ps", ChildProcess.make("ps", ["-ax"]))).pipe(
        timeoutProcess("5 seconds"),
      );
      export const page = withSpan(http.get(url)).pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows the output of a command in a call whose function puts an Effect timeout on something else",
    `
      const fetchUrl = (url: string) => http.get(url).pipe(Effect.timeout("5 seconds"));
      export const page = Effect.gen(function* () {
        return yield* fetchUrl(yield* spawnAndCollect("echo", ChildProcess.make("echo", ["url"])));
      });
    `,
  );

  rule.valid(
    "allows an Effect timeout on a call that takes the finished output of a command",
    `
      export const page = Effect.gen(function* () {
        return yield* http
          .get(yield* spawner.string(ChildProcess.make("tool", [])))
          .pipe(Effect.timeout(500));
      });
      export const title = Effect.gen(function* () {
        return yield* Effect.timeout(
          http.get(yield* spawnAndCollect("tool", ChildProcess.make("tool", []))),
          500,
        );
      });
      export const read = async () =>
        Effect.runPromise(
          http
            .get(await Effect.runPromise(spawner.string(ChildProcess.make("tool", []))))
            .pipe(Effect.timeout(500)),
        );
    `,
  );

  rule.invalid(
    "reports an Effect timeout around a generator whose call takes the output of a command",
    `
      export const page = Effect.gen(function* () {
        return yield* http.get(yield* spawner.string(ChildProcess.make("tool", [])));
      }).pipe(Effect.timeout(500));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports an Effect timeout around a generator that reads a member of a command's output",
    `
      export const version = Effect.gen(function* () {
        return (yield* spawner.string(ChildProcess.make("tool", ["--version"]))).trim();
      }).pipe(Effect.timeout(500));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports an Effect timeout on a call that takes a process still running",
    `
      export const output = Effect.gen(function* () {
        return yield* collect(yield* spawner.spawn(ChildProcess.make("tool", []))).pipe(
          Effect.timeout(500),
        );
      });
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports a process still running that yielding the command itself started",
    `
      export const output = Effect.gen(function* () {
        return yield* collect(yield* ChildProcess.make("tool", [])).pipe(Effect.timeout(500));
      });
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.invalid(
    "reports a wait for a process whose start has a later step that keeps it",
    `
      export const output = Effect.gen(function* () {
        const child = yield* spawner
          .spawn(ChildProcess.make("tool", []))
          .pipe(Effect.mapError(toSpawnError));
        return yield* child.exitCode.pipe(Effect.timeout(500));
      });
    `,
    (output) => assert.match(output, MESSAGE),
  );

  rule.valid(
    "ignores a timeout on a call that takes what a finished process gave back",
    `
      export const page = Effect.gen(function* () {
        const code = yield* Effect.flatMap(
          spawner.spawn(ChildProcess.make("tool", [])),
          (child) => child.exitCode,
        );
        yield* send(code).pipe(Effect.timeout(500));
        yield* send(
          yield* spawner.spawn(ChildProcess.make("tool", [])).pipe(
            Effect.flatMap((child) => child.exitCode),
          ),
        ).pipe(Effect.timeout(500));
        yield* send(yield* collect(yield* spawner.spawn(ChildProcess.make("tool", [])))).pipe(
          Effect.timeout(500),
        );
      });
    `,
  );

  rule.valid(
    "allows a command in a named step that puts an Effect timeout on something else",
    `
      const afterCheck = (effect: Effect.Effect<string>) =>
        http.get(url).pipe(Effect.timeout("5 seconds"), Effect.andThen(effect));
      export const read = spawnAndCollect("ps", ChildProcess.make("ps", ["-ax"])).pipe(afterCheck);
    `,
  );
});

const everyTimeout = createOxlintRuleHarness("t3code/no-bare-process-timeout", {
  ruleOptions: [{ everyTimeout: true }],
});

describe("t3code/no-bare-process-timeout with everyTimeout", () => {
  everyTimeout.invalid(
    "reports an Effect timeout on a command that another file starts",
    `
      import * as Git from "./GitWorkflowService.ts";
      export const unmerged = (cwd: string) =>
        Git.unmergedWork(cwd).pipe(Effect.timeout("10 seconds"));
    `,
    (output) => assert.match(output, MESSAGE),
  );

  everyTimeout.valid(
    "allows the shared deadline on a command that another file starts",
    `
      import * as Git from "./GitWorkflowService.ts";
      export const unmerged = (cwd: string) =>
        Git.unmergedWork(cwd).pipe(timeoutProcess("10 seconds"));
    `,
  );
});
