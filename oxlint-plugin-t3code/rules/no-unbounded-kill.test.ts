import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unbounded-kill");

describe("t3code/no-unbounded-kill", () => {
  rule.valid(
    "allows a kill with a limit, by force, or with options it cannot read",
    `
      const byForce = "SIGKILL";
      export const stop = Effect.gen(function* () {
        yield* handle.kill({ killSignal: "SIGTERM", forceKillAfter: "1 second" });
        yield* handle.kill({ forceKillAfter }).pipe(Effect.ignore);
        yield* handle.kill({ killSignal: "SIGKILL" });
        yield* handle.kill({ killSignal: byForce });
        yield* handle.kill(options);
        yield* handle.kill({ ...options });
        yield* agentScope.kill(threadId);
      });
    `,
  );

  rule.valid(
    "leaves the kill of a Node process alone",
    `
      child.kill();
      const killed = child.kill();
      export const kill = () => child.kill();
      export const port = { kill: () => child.kill("SIGTERM") };
      export const timer = setTimeout(() => child.kill(), 1_000);
      export const stop = Effect.sync(() => child.kill()).pipe(Effect.asVoid);
      export const told = Effect.map(Effect.void, () => child.kill());
      export const answered = Effect.succeed({ killed: child.kill() });
      export const replaced = Effect.as(start, child.kill());
      export const replacedInPipe = start.pipe(Effect.as(child.kill()));
      export const filtered = Effect.filterOrFail(start, () => child.kill());
      export const failed = start.pipe(
        Effect.mapError((cause) => {
          return { cause, killed: child.kill() };
        }),
      );
      export const checked = Effect.flatMap(start, () =>
        child.kill() ? Effect.void : Effect.fail("It has ended."),
      );
      export const checkedShortly = Effect.flatMap(
        start,
        () => (child.kill() && Effect.void) || Effect.fail("It has ended."),
      );
      export const scoped = Effect.acquireRelease(start, () =>
        Effect.sync(() => {
          child.kill();
        }),
      );
      export const closed = Effect.callback((resume) => {
        child.once("close", () => resume(Effect.void));
        child.kill();
      });
    `,
  );

  rule.invalid(
    "reports the release that repeats the spawner's own without its limit",
    `
      export const start = Effect.acquireRelease(spawner.spawn(command), (child) =>
        child.kill().pipe(Effect.ignore),
      );
    `,
    (output) => {
      assert.match(output, /forceKillAfter/);
    },
  );

  rule.invalid(
    "reports a release that is the kill itself",
    `
      export const start = Effect.acquireRelease(spawner.spawn(command), (child) => child.kill());
    `,
  );

  rule.invalid(
    "reports a kill that a callback returns out of its body",
    `
      export const stop = Effect.flatMap(spawner.spawn(command), (handle) => {
        if (!isRunning) return Effect.void;
        return handle.kill();
      });
    `,
  );

  rule.invalid(
    "reports a kill that a callback gives a step as one of several effects",
    `
      export const stop = Effect.suspend(() => Effect.all([stopUnit, handle?.kill() ?? Effect.void]));
    `,
  );

  rule.invalid(
    "reports a kill that is the fallback of a condition",
    `
      export const stop = Effect.flatMap(start, (handle) => (isRunning && handle.kill()) || Effect.void);
    `,
  );

  describe("reports a kill that a step runs before it makes a plain value of the result", () => {
    rule.invalid("by itself", `export const stop = Effect.map(handle.kill(), () => "ended");`);
    rule.invalid("for a value", `export const stop = Effect.as(handle.kill(), "ended");`);
    rule.invalid(
      "as the second of two",
      `export const stop = Effect.zipWith(Effect.void, handle.kill(), () => true);`,
    );
    rule.invalid(
      "as the second of two in a pipe",
      `export const stop = Effect.void.pipe(Effect.zipWith(handle.kill(), () => true));`,
    );
    rule.invalid("in a call of its own", `export const stop = Effect.as("ended")(handle.kill());`);
  });

  rule.invalid(
    "reports a kill that is the clean-up of a wait",
    `
      export const wait = Effect.callback((resume) => {
        timer.once("end", () => resume(Effect.void));
        return handle.kill();
      });
    `,
  );

  rule.invalid(
    "reports a release that is given to a scope",
    `export const release = Scope.addFinalizer(scope, handle.kill());`,
  );

  rule.invalid(
    "reports a release that is given to a stream",
    `export const output = handle.stdout.pipe(Stream.ensuring(handle.kill()));`,
  );

  rule.invalid(
    "reports a kill in a generator",
    `
      export const stop = Effect.gen(function* () {
        yield* handle.kill({ killSignal: "SIGTERM" });
      });
    `,
  );

  rule.invalid(
    "reports a kill that a step runs as an option",
    `
      export const wait = handle.exitCode.pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => handle.kill() }),
      );
    `,
  );
});
