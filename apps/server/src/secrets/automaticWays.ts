// What an agent can do on this machine instead of asking the user for a secret. The shared agent
// setup keeps that list and checks each way on the spot, so a way named here works right now.
// A machine without the setup has no list, and its agents ask the user as before.
import type { SecretRequestKind } from "@t3tools/contracts/secretRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

/** One check can sign in to another machine; the user's card opens after this long without an answer. */
const FIND_TIMEOUT = "90 seconds";
const FIND_MAX_OUTPUT_BYTES = 64 * 1024;
/** The program's exit code for a kind it has no list for. */
const UNKNOWN_KIND_EXIT = 2;

const AutomaticWay = Schema.Struct({
  id: Schema.String,
  /** The command to run instead. */
  run: Schema.String,
  /** When it fits. */
  when: Schema.String,
});
export type AutomaticWay = typeof AutomaticWay.Type;

const decodeAnswer = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ ways: Schema.Array(AutomaticWay) })),
);

/** Finds the ways that work here for one kind of secret. Empty when there is none or the list fails. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const node = yield* HostProcess.ExecutablePath;
  const home = yield* HostProcess.HomeDirectory;
  const program = path.join(home, ".agents", "tools", "credential-ways.mjs");

  return Effect.fn("automaticWays.find")(
    function* (kind: SecretRequestKind) {
      yield* Effect.annotateCurrentSpan({ "secret_request.kind": kind });
      if (!(yield* fileSystem.exists(program))) return [];
      const result = yield* runner.run({
        command: node,
        args: [program, "find", kind],
        env: { ELECTRON_RUN_AS_NODE: "1" },
        cwd: home,
        timeout: FIND_TIMEOUT,
        maxOutputBytes: FIND_MAX_OUTPUT_BYTES,
      });
      if (result.code === UNKNOWN_KIND_EXIT) return [];
      if (result.code !== 0) {
        yield* Effect.logWarning("Could not check for an automatic way to a secret", {
          kind,
          exit: result.code,
        });
        return [];
      }
      return (yield* decodeAnswer(result.stdout)).ways;
    },
    (effect, kind) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not check for an automatic way to a secret", {
            kind,
            reason: error._tag,
          }).pipe(Effect.as<ReadonlyArray<AutomaticWay>>([])),
        ),
      ),
  );
});
