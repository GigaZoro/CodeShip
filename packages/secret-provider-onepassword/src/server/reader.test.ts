import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { driver } from "./driver.ts";
import { findReaderVault } from "./reader.ts";

const VAULT = "v".repeat(26);
const ITEM = "i".repeat(26);
const config = { auth: "vault-reader", vault: VAULT } as const;
const reference = (field: string) => `op://${VAULT}/${ITEM}/${field}`;
const encoder = new TextEncoder();

interface Request {
  readonly fields: ReadonlyArray<{ readonly item: string; readonly field: string }>;
}
interface Ended {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
}

/** A sudo that starts the reader, which answers each request with `answer`. */
function fakeReader(answer: (request: Request) => Ended) {
  const commands: Array<ChildProcess.StandardCommand> = [];
  const requests: Array<Request> = [];
  const started = Deferred.makeUnsafe<void>();
  const spawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command)) throw new Error("Unexpected pipeline");
        const { stdin } = command.options;
        if (!Stream.isStream(stdin)) throw new Error("The request must go through stdin");
        const request = JSON.parse(
          yield* stdin.pipe(Stream.orDie, Stream.decodeText(), Stream.mkString),
        ) as Request;
        commands.push(command);
        requests.push(request);
        const ended = answer(request);
        yield* Deferred.succeed(started, undefined);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: ended.hang
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(ended.code ?? 0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(ended.stdout ?? "")),
          stderr: Stream.make(encoder.encode(ended.stderr ?? "")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );
  // No file is read: what the reader needs, it gets on stdin.
  const layer = Layer.mergeAll(spawner, NodeCrypto.layer, FileSystem.layerNoop({}));
  return { layer, commands, requests, started };
}

const json = (answer: unknown): Ended => ({ stdout: `${JSON.stringify(answer)}\n` });
const valuesOf = ({ fields }: Request) =>
  json({ ok: true, values: fields.map(({ field }) => ({ value: `secret of ${field}` })) });
const refusal = (reason: string): Ended => ({ ...json({ ok: false, reason }), code: 1 });

const read = (
  reader: ReturnType<typeof fakeReader>,
  references: ReadonlyArray<string>,
  platform: NodeJS.Platform = "darwin",
) =>
  driver.read(config, references).pipe(
    Effect.map((outcomes) =>
      outcomes.map((outcome) =>
        outcome._tag === "Resolved" ? outcome.value : { failed: outcome.reason },
      ),
    ),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provide(reader.layer),
  );

const hintOf = (reader: ReturnType<typeof fakeReader>) =>
  driver.read(config, [reference("key")]).pipe(
    Effect.map(([outcome]) => (outcome?._tag === "Failed" ? outcome.hint : undefined)),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(reader.layer),
  );

describe("reading through the vault reader", () => {
  it.effect.each([
    ["darwin", "_codeshipvault", "/Library/PrivilegedHelperTools/codeship-vault/reader"],
    ["linux", "codeship-vault", "/usr/local/libexec/codeship-vault/reader"],
  ] as const)("asks for every reference in one start on %s", ([platform, user, program]) =>
    Effect.gen(function* () {
      const reader = fakeReader(valuesOf);

      const outcomes = yield* read(
        reader,
        [reference("key"), reference("Section 1/token"), reference("code?attribute=otp")],
        platform,
      );

      assert.deepStrictEqual(outcomes, [
        "secret of key",
        "secret of Section 1/token",
        "secret of code",
      ]);
      assert.deepStrictEqual(reader.requests as ReadonlyArray<unknown>, [
        {
          action: "read",
          for: "CodeShip provider settings",
          fields: [
            { item: ITEM, field: "key" },
            { item: ITEM, field: "Section 1/token" },
            { item: ITEM, field: "code", code: true },
          ],
          reserve: true,
        },
      ]);
      const [command] = reader.commands;
      assert.deepStrictEqual(
        [command?.command, ...(command?.args ?? [])],
        ["/usr/bin/sudo", "-k", "-n", "-u", user, program],
      );
      const { cwd, env, extendEnv, shell } = command!.options;
      assert.deepStrictEqual(
        { cwd, env, extendEnv, shell },
        { cwd: "/", env: {}, extendEnv: false, shell: false },
      );
    }),
  );

  it.effect("splits what one start cannot take and keeps the order", () =>
    Effect.gen(function* () {
      const reader = fakeReader(valuesOf);
      const fields = Array.from({ length: 51 }, (_, index) => `field-${index}`);

      const outcomes = yield* read(reader, fields.map(reference));

      assert.deepStrictEqual(
        outcomes,
        fields.map((field) => `secret of ${field}`),
      );
      assert.deepStrictEqual(
        reader.requests.map((request) => request.fields.length),
        [50, 1],
      );
    }),
  );

  it.effect("passes a value on exactly and says what was wrong with the others", () =>
    Effect.gen(function* () {
      const values = [
        { value: " pass word \n" },
        { value: " \n" },
        { reason: "missing" },
        { reason: "refused" },
        { reason: "empty" },
        { reason: "not_text" },
        { reason: "a reason of a newer reader" },
      ];
      const reader = fakeReader(() => json({ ok: true, values }));

      const outcomes = yield* read(
        reader,
        values.map((_, index) => reference(`field-${index}`)),
      );

      assert.deepStrictEqual(outcomes, [
        " pass word \n",
        { failed: "not_found" },
        { failed: "not_found" },
        { failed: "permission_denied" },
        { failed: "not_found" },
        { failed: "not_found" },
        { failed: "unknown_error" },
      ]);
    }),
  );

  it.effect.each([
    ["rate_limited", "rate_limited"],
    ["reserve", "rate_limited"],
    ["timeout", "timeout"],
    ["unreachable", "provider_unavailable"],
    ["token", "provider_unavailable"],
    ["denied", "permission_denied"],
    ["broken", "unknown_error"],
  ] as const)("starts nothing more after it refused a whole call: %s", ([reason, failed]) =>
    Effect.gen(function* () {
      const reader = fakeReader(() => refusal(reason));
      const references = Array.from({ length: 51 }, (_, index) => reference(`field-${index}`));

      const outcomes = yield* read(reader, references);

      assert.deepStrictEqual(
        outcomes,
        references.map(() => ({ failed })),
      );
      assert.lengthOf(reader.commands, 1);
    }),
  );

  it.effect.each([
    ["fewer values than it was asked for", json({ ok: true, values: [{ value: "hunter2" }] })],
    ["text that is not its answer", { stdout: '{"ok":true,"values":[{"value":"hunter2"' }],
    ["an answer of another shape", json({ ok: true, values: [{ text: "hunter2" }, {}] })],
  ] as const)("uses nothing of %s, and logs none of it", ([, ended]) =>
    Effect.gen(function* () {
      const messages: unknown[] = [];
      const logger = Logger.make(({ message }) => messages.push(message));
      const reader = fakeReader(() => ended);

      const outcomes = yield* read(reader, [reference("key"), reference("token")]).pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );

      assert.deepStrictEqual(outcomes, [{ failed: "unknown_error" }, { failed: "unknown_error" }]);
      assert.notInclude(JSON.stringify(messages), "hunter2");
    }),
  );

  it.effect.each([
    ["sudo: unknown user codeship-vault", /has no vault reader/],
    ["sudo: /usr/local/libexec/codeship-vault/reader: command not found", /has no vault reader/],
    ["sudo: a password is required", /sudo policy/],
    ["Sorry, user me is not allowed to execute '/usr/local/libexec/…' as …", /sudo policy/],
    ["me is not in the sudoers file.", /sudo policy/],
    ["sudo: unable to fork", /could not start/],
  ] as const)("says what to set up when sudo answers: %s", ([stderr, hint]) =>
    Effect.gen(function* () {
      assert.match((yield* hintOf(fakeReader(() => ({ stderr, code: 1 })))) ?? "", hint);
    }),
  );

  it.effect("waits a little longer than the reader, then starts nothing more", () =>
    Effect.gen(function* () {
      const reader = fakeReader(() => ({ hang: true }));
      const references = Array.from({ length: 51 }, (_, index) => reference(`field-${index}`));

      const running = yield* Effect.forkChild(read(reader, references));
      yield* Deferred.await(reader.started);
      yield* TestClock.adjust("46 seconds");
      assert.isUndefined(running.pollUnsafe());
      yield* TestClock.adjust("4 seconds");

      assert.deepStrictEqual(
        yield* Fiber.join(running),
        references.map(() => ({ failed: "timeout" as const })),
      );
      assert.lengthOf(reader.commands, 1);
    }),
  );

  it.effect("starts nothing on Windows", () =>
    Effect.gen(function* () {
      const reader = fakeReader(valuesOf);

      assert.deepStrictEqual(yield* read(reader, [reference("key")], "win32"), [
        { failed: "provider_unavailable" },
      ]);
      assert.lengthOf(reader.commands, 0);
    }),
  );
});

describe("finding the reader's vault", () => {
  const LINUX_SETTINGS = "/usr/local/libexec/codeship-vault/reader.json";
  const find = (platform: NodeJS.Platform, file: string, content: string) =>
    findReaderVault().pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provide(
        FileSystem.layerNoop({
          exists: (path) => Effect.succeed(path === file),
          readFileString: () => Effect.succeed(content),
        }),
      ),
    );
  const settings = (vault: unknown) => JSON.stringify({ vault, op: "/usr/bin/op", refused: [] });

  it.effect("reads it from the settings beside the reader", () =>
    Effect.gen(function* () {
      const macSettings = "/Library/PrivilegedHelperTools/codeship-vault/reader.json";
      assert.equal(yield* find("darwin", macSettings, settings(VAULT)), VAULT);
      assert.equal(yield* find("linux", LINUX_SETTINGS, settings(VAULT)), VAULT);
    }),
  );

  it.effect.each([
    ["a server without a reader", "linux", "/elsewhere.json", settings(VAULT)],
    ["Windows", "win32", LINUX_SETTINGS, settings(VAULT)],
    ["settings that are not JSON", "linux", LINUX_SETTINGS, "{"],
    ["settings without a vault", "linux", LINUX_SETTINGS, settings(undefined)],
    ["a name for the vault's ID", "linux", LINUX_SETTINGS, settings("Agents")],
  ] as const)("finds none for %s", ([, platform, file, content]) =>
    Effect.gen(function* () {
      assert.isUndefined(yield* find(platform, file, content));
    }),
  );
});
