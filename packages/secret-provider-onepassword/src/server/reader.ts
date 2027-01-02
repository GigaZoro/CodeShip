import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import type { SecretReadOutcome } from "@t3tools/secret-provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess } from "effect/process";

import { isOnePasswordId } from "../shared/definition.ts";
import {
  isFailure,
  noAnswerInTime,
  outcomeOf,
  readerFailure,
  readerNotStarted,
  sudoFailure,
  unknownError,
  unsupportedPlatform,
} from "./failures.ts";

// The vault reader is a program of root's that alone can read the 1Password token. agent-config
// installs it with a sudo rule for exactly this command line: one argument more is refused.
const READERS = {
  darwin: {
    user: "_codeshipvault",
    program: "/Library/PrivilegedHelperTools/codeship-vault/reader",
  },
  linux: { user: "codeship-vault", program: "/usr/local/libexec/codeship-vault/reader" },
} as const;
type ReaderHost = keyof typeof READERS;
const SUDO = "/usr/bin/sudo";

const MAX_FIELDS = 50;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
// The reader ends itself after 45 seconds. Nobody but root can end it sooner.
const ANSWER_TIMEOUT = Duration.seconds(50);

const isReaderHost = (platform: NodeJS.Platform): platform is ReaderHost => platform in READERS;

const Request = Schema.Struct({
  action: Schema.Literal("read"),
  for: Schema.String,
  fields: Schema.Array(
    Schema.Struct({
      item: Schema.String,
      field: Schema.String,
      code: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  reserve: Schema.Boolean,
});
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Request));

const Answer = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    values: Schema.Array(
      Schema.Union([
        Schema.Struct({ value: Schema.String }),
        Schema.Struct({ reason: Schema.String }),
      ]),
    ),
  }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
]);
const decodeAnswer = Schema.decodeEffect(Schema.fromJsonString(Answer));

const decodeSettings = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ vault: Schema.String })),
);

/** What the reader calls the field of a reference that the definition accepted. */
const fieldOf = (reference: string): (typeof Request.Type)["fields"][number] => {
  const [path = "", query] = reference.slice("op://".length).split("?");
  const [, item = "", ...field] = path.split("/");
  return { item, field: field.join("/"), ...(query === undefined ? {} : { code: true }) };
};

const ask = Effect.fn("VaultReader.ask")(
  function* (host: ReaderHost, references: ReadonlyArray<string>) {
    const { user, program } = READERS[host];
    const request = yield* encodeRequest({
      action: "read",
      for: "CodeShip provider settings",
      fields: references.map(fieldOf),
      // The reader keeps the last of the day's requests for the keys that providers need.
      reserve: true,
    });
    const result = yield* spawnAndCollect(
      SUDO,
      // With -k, only the sudo rule can answer, never a password typed a moment ago.
      ChildProcess.make(SUDO, ["-k", "-n", "-u", user, program], {
        cwd: "/",
        env: {},
        extendEnv: false,
        shell: false,
        stdin: Stream.make(new TextEncoder().encode(request)),
      }),
      { maxStdoutBytes: MAX_ANSWER_BYTES },
    );
    if (result.stdout === "") {
      const failure = sudoFailure(result.stderr);
      yield* Effect.logWarning("The vault reader gave no answer", {
        reason: failure.reason,
        exitCode: result.code,
      });
      return failure;
    }
    const answer = yield* decodeAnswer(result.stdout);
    if (!answer.ok) return readerFailure(answer.reason);
    if (answer.values.length !== references.length) return unknownError;
    return answer.values.map((field) =>
      "reason" in field ? readerFailure(field.reason) : outcomeOf(field.value),
    );
  },
  Effect.timeoutOrElse({
    duration: ANSWER_TIMEOUT,
    orElse: () => Effect.succeed(noAnswerInTime("vault-reader")),
  }),
  // The error can hold the answer, so only its kind reaches the log.
  Effect.catch((error) =>
    Effect.logWarning("Could not read through the vault reader", { error: error._tag }).pipe(
      Effect.as(error._tag === "SchemaError" ? unknownError : readerNotStarted),
    ),
  ),
);

/** Reads with one start of the reader for every 50 references. None is ever repeated. */
export const readThroughReader = Effect.fn("VaultReader.read")(function* (
  references: ReadonlyArray<string>,
) {
  const platform = yield* HostProcess.Platform;
  if (!isReaderHost(platform)) {
    return references.map((): SecretReadOutcome => unsupportedPlatform("vault-reader"));
  }
  const outcomes: Array<SecretReadOutcome> = [];
  for (const batch of Arr.chunksOf(references, MAX_FIELDS)) {
    const answer = yield* ask(platform, batch);
    if (isFailure(answer)) {
      // What fails a whole call is true of the next one too.
      return [...outcomes, ...references.slice(outcomes.length).map(() => answer)];
    }
    outcomes.push(...answer);
  }
  return outcomes;
});

/** The vault this server's reader reads, or undefined on a server without a reader. */
export const findReaderVault = Effect.fn("VaultReader.findVault")(function* () {
  const platform = yield* HostProcess.Platform;
  if (!isReaderHost(platform)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const settings = `${READERS[platform].program}.json`;
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(settings))) return undefined;
    const { vault } = yield* decodeSettings(yield* fs.readFileString(settings));
    if (isOnePasswordId(vault)) return vault;
    yield* Effect.logWarning("The vault reader's settings name no vault");
    return undefined;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read the vault reader's settings", { error: error._tag }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});
