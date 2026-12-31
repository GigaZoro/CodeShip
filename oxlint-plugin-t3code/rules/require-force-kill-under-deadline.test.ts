import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/require-force-kill-under-deadline");

describe("t3code/require-force-kill-under-deadline", () => {
  rule.valid(
    "allows a command under a deadline that has a forceKillAfter",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore", forceKillAfter: "1 second" }))
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows a command with no deadline",
    `
      export const read = spawner.string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore" }));
    `,
  );

  rule.valid(
    "skips options it cannot read",
    `
      export const spread = spawner
        .string(ChildProcess.make("ps", [], { ...shared, stdin: "ignore" }))
        .pipe(Effect.timeout("5 seconds"));
      export const variable = spawner
        .string(ChildProcess.make("ps", [], options))
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows a command spawnAndCollect gives its own forceKillAfter",
    `
      export const probe = spawnAndCollect("claude", ChildProcess.make("claude", ["--version"])).pipe(
        Effect.timeoutOption("4 seconds"),
      );
    `,
  );

  rule.valid(
    "reads the options of the template form",
    `
      export const read = spawner
        .string(ChildProcess.make({ forceKillAfter: "1 second" })\`ps -ax\`)
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "ignores a timeout inside another step's callback",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", []))
        .pipe(Effect.orElse(() => fallback.pipe(Effect.timeout("5 seconds"))));
    `,
  );

  rule.valid(
    "ignores a helper defined under a deadline that runs later",
    `
      export const make = Effect.gen(function* () {
        const login = Effect.fn("login")(function* () {
          return yield* spawner.spawn(ChildProcess.make("agy", ["--login"]));
        });
        return { login };
      }).pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows a command held in a variable that spawnAndCollect runs",
    `
      export const read = Effect.gen(function* () {
        const store = ChildProcess.make("security", ["find-generic-password"], { stdin: "ignore" });
        return yield* spawnAndCollect(store.command, store);
      }).pipe(Effect.timeoutOption("4 seconds"));
    `,
  );

  rule.valid(
    "ignores a timeout on the output a command gave back",
    `
      export const read = Effect.gen(function* () {
        const output = yield* spawner.string(ChildProcess.make("ps", ["-ax"]));
        return yield* parse(output).pipe(Effect.timeout("5 seconds"));
      });
    `,
  );

  rule.valid(
    "ignores a timeout on a call that takes the output a command gave back",
    `
      export const page = Effect.gen(function* () {
        return yield* http
          .get(yield* spawner.string(ChildProcess.make("tool", [])))
          .pipe(Effect.timeout(500));
      });
    `,
  );

  rule.invalid(
    "reports a process still running that a call under a timeout takes",
    `
      export const output = Effect.gen(function* () {
        return yield* collect(yield* spawner.spawn(ChildProcess.make("tool", []))).pipe(
          Effect.timeout(500),
        );
      });
    `,
    (output) => assert.match(output, /forceKillAfter/),
  );

  rule.invalid(
    "reports a process still running that yielding the command itself started",
    `
      export const output = Effect.gen(function* () {
        return yield* collect(yield* ChildProcess.make("tool", [])).pipe(Effect.timeout(500));
      });
    `,
    (output) => assert.match(output, /forceKillAfter/),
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
    (output) => assert.match(output, /forceKillAfter/),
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
    "allows options whose conditional spread sets forceKillAfter either way",
    `
      export const read = spawner
        .string(
          ChildProcess.make("ps", [], {
            ...(slow ? { forceKillAfter: "5 seconds" } : { forceKillAfter: "1 second" }),
          }),
        )
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.invalid(
    "reports a command under the server's own process deadline",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore" }))
        .pipe(timeoutProcess("5 seconds"));
    `,
  );

  rule.invalid(
    "reports a command under that deadline from a namespace import",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore" }))
        .pipe(ProcessDeadline.timeoutProcess("5 seconds"));
    `,
  );

  rule.invalid(
    "reports a process whose exit a timeout waits for",
    `
      export const serve = Effect.gen(function* () {
        const server = yield* spawner.spawn(ChildProcess.make("t3", ["serve"]));
        yield* server.exitCode.pipe(Effect.timeout("10 seconds"), Effect.ignore);
      });
    `,
  );

  rule.invalid(
    "reports a timeout in one branch of a pipe step",
    `
      export const probe = (timeoutMs: number | null) =>
        spawner
          .string(ChildProcess.make("npm", ["outdated"], { shell: true }))
          .pipe(Effect.scoped, (scoped) =>
            timeoutMs === null ? scoped : scoped.pipe(Effect.timeoutOption(timeoutMs)),
          );
    `,
  );

  rule.invalid(
    "reads options spread from conditional object literals",
    `
      export const run = (cwd?: string) =>
        spawner
          .string(ChildProcess.make("npm", ["view"], { ...(cwd ? { cwd } : {}), shell: true }))
          .pipe(Effect.timeout("30 seconds"));
    `,
  );

  rule.valid(
    "ignores a timeout on reading a process's pid",
    `
      export const serve = Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make("t3", ["serve"]));
        yield* Effect.log(String(child.pid)).pipe(Effect.timeout("1 second"));
      });
    `,
  );

  rule.valid(
    "ignores a timeout on what a nested generator gave back",
    `
      export const read = Effect.gen(function* () {
        const code = yield* Effect.gen(function* () {
          const child = yield* spawner.spawn(ChildProcess.make("ps", []));
          return yield* child.exitCode;
        });
        yield* Effect.log(code.toString()).pipe(Effect.timeout("1 second"));
      });
    `,
  );

  rule.invalid(
    "reads conditional options passed directly",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", [], slow ? { cwd: "/" } : { stdin: "ignore" }))
        .pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.invalid(
    "reports a command held in a const and spawned under a deadline",
    `
      const query = ChildProcess.make("gsettings", ["get", "a", "b"], { stdin: "ignore" });
      export const read = Effect.gen(function* () {
        return yield* spawner.string(query);
      }).pipe(Effect.timeout("2 seconds"));
    `,
  );

  rule.invalid(
    "reports a generator held in a const that a later step times out",
    `
      const list = Effect.gen(function* () {
        return yield* spawner.string(ChildProcess.make("ps", ["-ax"]));
      });
      export const read = list.pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.invalid(
    "reports a command assigned to a let and spawned under a deadline",
    `
      export const read = (useGh: boolean) => {
        let command;
        if (useGh) command = ChildProcess.make("gh", ["api"], { stdin: "ignore" });
        else command = ChildProcess.make("az", ["devops"], { stdin: "ignore", forceKillAfter: "1 second" });
        return spawner.string(command).pipe(Effect.timeout("2 seconds"));
      };
    `,
  );

  rule.invalid(
    "reports a helper whose caller sets the deadline",
    `
      const runCommand = Effect.fn("runCommand")(function* (command: string) {
        const child = yield* spawner.spawn(ChildProcess.make(command, [], { stdout: "ignore" }));
        return yield* child.exitCode;
      }, Effect.scoped);
      export const extract = runCommand("tar").pipe(Effect.timeout("2 minutes"));
    `,
  );

  rule.invalid(
    "reports the template form with no options",
    `
      export const read = Effect.timeout(spawner.string(ChildProcess.make\`ps -ax\`), "5 seconds");
    `,
  );

  rule.invalid(
    "reports a command whose later pipe step is a timeout",
    `
      export const read = spawner
        .string(ChildProcess.make("ps", ["-ax"], { stdin: "ignore" }))
        .pipe(Effect.orElseSucceed(() => ""), Effect.timeout("5 seconds"));
    `,
    (output) => {
      assert.match(output, /forceKillAfter/);
    },
  );

  rule.invalid(
    "reports a command with no options inside a data-first timeout",
    `
      export const read = Effect.timeout(spawner.string(ChildProcess.make("ps", [])), "5 seconds");
    `,
  );

  rule.invalid(
    "reports a command in an Effect.fn body that a pipeable times out",
    `
      export const readVersion = Effect.fn("readVersion")(
        function* (executable: string) {
          const handle = yield* spawner.spawn(ChildProcess.make(executable, ["version"], { stdin: "ignore" }));
          return yield* handle.exitCode;
        },
        Effect.scoped,
        (effect) => Effect.timeoutOrElse(effect, { duration: "10 seconds", orElse: () => Effect.succeed(null) }),
      );
    `,
  );

  rule.invalid(
    "reports a command in a generator that pipe() times out",
    `
      export const read = pipe(
        Effect.gen(function* () {
          return yield* spawner.string(ChildProcess.make("ps", []));
        }),
        Effect.timeoutOption("5 seconds"),
      );
    `,
  );

  rule.valid(
    "allows a command with no deadline whose helper another call puts under a timeout",
    `
      const withSpan = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.withSpan("op"));
      export const serve = withSpan(spawner.spawn(ChildProcess.make("t3", ["serve"])));
      export const page = withSpan(http.get(url)).pipe(Effect.timeout("5 seconds"));
    `,
  );

  rule.valid(
    "allows a command given to a function whose deadline is around spawnAndCollect",
    `
      const run = (name: string, command: ChildProcess.Command) =>
        spawnAndCollect(name, command).pipe(timeoutProcess("5 seconds"));
      export const list = run("ps", ChildProcess.make("ps", ["-ax"]));
    `,
  );
});
