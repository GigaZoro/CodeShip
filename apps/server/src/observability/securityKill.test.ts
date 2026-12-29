import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { readSecurityKill } from "./securityKill.ts";

const APP_PID = 43443;
const LAST_SAMPLE = "2026-12-26T17:26:17.000Z";

/** A line launchd logged on macOS 26 when SentinelOne killed the desktop app, trimmed. */
const line = ({
  sender = "sentineld_helper[688]",
  pid = APP_PID,
  timestamp = "2026-12-26 19:26:19.275098+0200",
} = {}) =>
  JSON.stringify({
    eventType: "logEvent",
    subsystem: `gui/501/application.com.t3tools.t3code.929753965.929754023 [${pid}]`,
    processImagePath: "/sbin/launchd",
    timestamp,
    eventMessage: `exited due to SIGKILL | sent by ${sender}, ran for 40976299ms`,
    processID: 1,
  });

const read = (
  lines: ReadonlyArray<string>,
  {
    code = 0,
    onRun,
  }: { code?: number; onRun?: (input: ProcessRunner.ProcessRunInput) => void } = {},
) =>
  readSecurityKill({ pids: [43500, APP_PID], lastSampleAtMs: Date.parse(LAST_SAMPLE) }).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.sync(() => {
          onRun?.(input);
          return {
            stdout: [...lines, '{"count":1,"finished":1}', ""].join("\n"),
            stderr: "",
            code: ChildProcessSpawner.ExitCode(code),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    }),
  );

describe("readSecurityKill", () => {
  it.effect("names the agent that killed the app the server ran in, and when", () =>
    Effect.gen(function* () {
      const inputs: ProcessRunner.ProcessRunInput[] = [];
      const kill = yield* read([line({ pid: 1 }), line()], {
        onRun: (input) => inputs.push(input),
      });

      assert.deepEqual(kill, { agent: "sentineld_helper", at: "2026-12-26T17:26:19.275Z" });
      assert.lengthOf(inputs, 1);
      // The shell's own `log` is a builtin that finds nothing.
      assert.deepInclude(inputs[0], { command: "/usr/bin/log", detached: false });
      const seconds = Date.parse(LAST_SAMPLE) / 1000;
      assert.includeMembers([...inputs[0]!.args], [`@${seconds - 60}`, `@${seconds + 300}`]);
    }),
  );

  it.effect.each([
    ["the log holds no kill", []],
    ["the agent killed another app", [line({ pid: 555 })]],
    ["a person force-quit the app", [line({ sender: "Activity Monitor[901]" })]],
    ["launchd ended it", [line({ sender: "launchd[1] during teardown" })]],
    ["the sender is no plain process name", [line({ sender: "Sophos/Users/me/tool[901]" })]],
    ["the line has no readable time", [line({ timestamp: "yesterday" })]],
    ["the output is not JSON", ["log: Could not open log store"]],
  ] as const)("names nobody when %s", ([, lines]) =>
    Effect.gen(function* () {
      assert.isUndefined(yield* read(lines));
    }),
  );

  it.effect("fails when the log cannot be read, which is not the same as naming nobody", () =>
    Effect.gen(function* () {
      const refused = yield* read([line()], { code: 77 }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refused), "a refused log is no answer");
      const failed = yield* readSecurityKill({
        pids: [APP_PID],
        lastSampleAtMs: Date.parse(LAST_SAMPLE),
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.fail(
              // A stop signal to the server's process group ends its log reader first.
              new ProcessRunner.ProcessReadError({
                command: input.command,
                argumentCount: input.args.length,
                stream: "exitCode",
                cause: new Error("Process interrupted due to receipt of signal: 'SIGTERM'"),
              }),
            ),
        }),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(failed), "a reader that was stopped is no answer");
    }),
  );
});
