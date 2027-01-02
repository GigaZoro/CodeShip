// @effect-diagnostics nodeBuiltinImport:off -- the fake `op` reads the template the driver wrote.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";

import { OnePasswordAccount, type OnePasswordSecretProviderConfig } from "../shared/definition.ts";
import { driver } from "./driver.ts";

const encoder = new TextEncoder();
const account = OnePasswordAccount.make("my.1password.com");
const serviceAccount = { auth: "linux-service-account" } as const;
const localServiceAccount = { auth: "service-account" } as const;

type OpResult = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
  readonly delay?: Duration.Input;
  readonly onExit?: () => void;
};

type Installed = Readonly<Record<string, { readonly uid?: number; readonly mode?: number }>>;

const INSTALL_PATH = /[\\/]op(?:\.exe)?$/;

// Every path named like op answers from `installed`, so the host's own copy never decides a test.
const hostWith = (installed: Installed) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      ...fs,
      exists: (path: string) =>
        INSTALL_PATH.test(path) ? Effect.succeed(path in installed) : fs.exists(path),
      stat: (path: string) =>
        INSTALL_PATH.test(path)
          ? Effect.map(fs.stat("/"), (info) => ({
              ...info,
              uid: Option.some(installed[path]?.uid ?? 0),
              mode: installed[path]?.mode ?? 0o755,
            }))
          : fs.stat(path),
    })),
  ).pipe(Layer.provide(NodeFileSystem.layer));

const DEFAULT_INSTALL: Installed = {
  "/usr/local/bin/op": {},
  "/usr/bin/op": {},
  "C:\\Program Files\\1Password CLI\\op.exe": {},
};

// The signature checks are the host's own programs; each test says which copies they accept.
const isSignatureCheck = (command: ChildProcess.StandardCommand) =>
  command.command === "/usr/bin/codesign" || "CODESHIP_OP" in (command.options.env ?? {});

// op starts no daemon, which would keep the token, when a folder is where it writes the pid file.
const isDaemonBlocked = ({ options }: ChildProcess.StandardCommand) =>
  options.cwd !== undefined &&
  NodeFS.statSync(
    NodePath.join(options.cwd, `com.agilebits.op.${process.getuid?.()}`, "op-daemon.pid"),
    { throwIfNoEntry: false },
  )?.isDirectory() === true;

function fakeOp(
  answer: (args: ReadonlyArray<string>, command: ChildProcess.StandardCommand) => OpResult,
  installed: Installed = DEFAULT_INSTALL,
  isSigned: (binary: string) => boolean = () => true,
) {
  const signatureChecks: Array<ChildProcess.StandardCommand> = [];
  const invocations: Array<ReadonlyArray<string>> = [];
  const commands: Array<ChildProcess.StandardCommand> = [];
  const daemonBlocked: Array<boolean> = [];
  const spawned = Deferred.makeUnsafe<void>();
  const layer = Layer.mergeAll(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) throw new Error("Unexpected pipeline");
          const args = command.args.map(String);
          let result: OpResult;
          if (isSignatureCheck(command)) {
            signatureChecks.push(command);
            const signed = isSigned(String(command.options.env?.CODESHIP_OP ?? args.at(-1)));
            result = { code: signed ? 0 : 1, stdout: signed ? "accepted" : "refused" };
          } else {
            invocations.push(args);
            commands.push(command);
            daemonBlocked.push(isDaemonBlocked(command));
            Deferred.doneUnsafe(spawned, Effect.void);
            result = answer(args, command);
          }
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: result.hang
              ? Effect.never
              : Effect.sleep(result.delay ?? 0).pipe(
                  Effect.andThen(Effect.sync(() => result.onExit?.())),
                  Effect.as(ChildProcessSpawner.ExitCode(result.code ?? 0)),
                ),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(result.stdout ?? "")),
            stderr: Stream.make(encoder.encode(result.stderr ?? "")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
    hostWith(installed),
    NodeCrypto.layer,
  );
  return { layer, invocations, commands, daemonBlocked, signatureChecks, spawned };
}

// op gets the token and folders of its own, and nothing it wrote there stays.
function assertOwnFolders(
  command: ChildProcess.StandardCommand,
  platform: "darwin" | "win32",
  token: string,
) {
  const directory = command.options.cwd!;
  assert.deepStrictEqual(command.options.env, {
    ...(platform === "win32"
      ? {
          SystemRoot: "C:\\Windows",
          USERPROFILE: directory,
          APPDATA: directory,
          LOCALAPPDATA: directory,
          TEMP: directory,
          TMP: directory,
        }
      : { HOME: directory, TMPDIR: directory }),
    OP_SERVICE_ACCOUNT_TOKEN: token,
  });
  assert.equal(command.args[command.args.indexOf("--config") + 1], directory);
  assert.isFalse(NodeFS.existsSync(directory));
}

const TEMPLATE_REFERENCE = /\{\{ (.+?) \}\}/g;
const templateOf = (args: ReadonlyArray<string>) =>
  NodeFS.readFileSync(args[args.indexOf("-i") + 1]!, "utf8");
const askedFor = (args: ReadonlyArray<string>) =>
  Array.from(templateOf(args).matchAll(TEMPLATE_REFERENCE), ([, reference]) => reference!);

// Answers `op inject` by substituting each `{{ reference }}` in the template file it was handed.
const injectFrom =
  (secretOf: (reference: string) => string) =>
  (args: ReadonlyArray<string>): OpResult => ({
    stdout: templateOf(args).replace(TEMPLATE_REFERENCE, (_, reference) => secretOf(reference)),
  });

const opError = (text: string): OpResult => ({
  code: 1,
  stderr: `[ERROR] 2027/01/02 10:00:00 ${text}\n`,
});

/** Each value, or the reason there is none. */
// Keeps the template off real disk I/O, so the virtual clock alone drives a read that fails.
const noTemplateFile = FileSystem.layerNoop({
  makeTempFileScoped: () => Effect.succeed("/template"),
  writeFileString: () => Effect.void,
});

const read = (config: OnePasswordSecretProviderConfig, references: ReadonlyArray<string>) =>
  driver
    .read(config, references)
    .pipe(
      Effect.map((outcomes) =>
        outcomes.map((outcome) =>
          outcome._tag === "Resolved" ? outcome.value : { failed: outcome.reason },
        ),
      ),
    );

describe("1Password driver", () => {
  it.runIf(isDarwinHost)(
    "round-trips a full service token through the guide's Keychain input",
    () => {
      const guide = NodeFS.readFileSync(
        new URL("../../../../docs/user/secrets-1password-service-account.md", import.meta.url),
        "utf8",
      );
      // Exercise only the literal format string, never a shell command from Markdown.
      const format = guide.match(
        /printf '(add-generic-password -s codeship-1password -a service-account -w %s)\\n' "\$token" \| \/usr\/bin\/security -i/,
      )?.[1];
      assert.isDefined(
        format,
        "Send the token on stdin. The security -w prompt cuts it at 128 characters.",
      );
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cs-op-test-"));
      const token = "ops_" + "x".repeat(846);
      const security = (args: string[], input?: string) =>
        NodeChildProcess.execFileSync("/usr/bin/security", args, {
          cwd: dir,
          encoding: "utf8",
          input,
        });
      const keychain = NodePath.join(dir, "test.keychain-db");
      try {
        security(["create-keychain", "-p", "fixture", keychain]);
        try {
          const command = format!.replace("codeship-1password", "cs-test").replace("%s", token);
          security(["-i"], `${command} "${keychain}"\n`);
          assert.equal(
            security([
              "find-generic-password",
              "-s",
              "cs-test",
              "-a",
              "service-account",
              "-w",
              keychain,
            ]).trim(),
            token,
          );
        } finally {
          security(["delete-keychain", keychain]);
        }
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.live.runIf(isWindowsHost)("reads a full DPAPI token without desktop sign-in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cs-op-test-" });
      const host = yield* HostProcess.Environment;
      const env = {
        SystemRoot: host.SystemRoot || host.SYSTEMROOT || host.windir || "C:\\Windows",
        LOCALAPPDATA: root,
        PSModulePath: windowsSystem32Path(host, String.raw`WindowsPowerShell\v1.0\Modules`),
      };
      const token = "ops_" + "x".repeat(846);
      yield* fs.makeDirectory(NodePath.join(root, "codeship-1password"));
      // PowerShell serializes a SecureString with the same DPAPI helper as ConvertFrom-SecureString.
      const encrypted = NodeChildProcess.execFileSync(
        windowsPowerShellPath(env),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          [
            "$ErrorActionPreference = 'Stop'",
            "$PSModuleAutoLoadingPreference = 'None'",
            "$secret = [System.Net.NetworkCredential]::new('', [Console]::In.ReadToEnd()).SecurePassword",
            "[xml]$xml = [System.Management.Automation.PSSerializer]::Serialize($secret)",
            "[Console]::Out.Write($xml.DocumentElement.InnerText.Trim())",
          ].join("; "),
        ],
        { env, input: token, encoding: "utf8" },
      );
      assert.match(encrypted, /^01000000[0-9a-f]+$/i);
      const file = NodePath.join(root, "codeship-1password", "service-account.dpapi");
      yield* fs.writeFileString(file, `${encrypted}\r\n`);
      const op = fakeOp((args, command) => {
        if (args.includes("inject")) return injectFrom(() => "value")(args);
        assert.equal(command.command, windowsPowerShellPath(env));
        const storeEnv: NodeJS.ProcessEnv = {};
        for (const [key, value] of Object.entries(command.options.env ?? {})) {
          if (typeof value !== "string") throw new Error("Expected a plain PowerShell environment");
          storeEnv[key] = value;
        }
        assert.equal(storeEnv.LOCALAPPDATA, root);
        const result = NodeChildProcess.spawnSync(command.command, args, {
          encoding: "utf8",
          cwd: command.options.cwd,
          env: storeEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (result.error) throw result.error;
        return { code: result.status ?? 1, stdout: result.stdout };
      });
      const reading = read(localServiceAccount, ["op://Vault/Item/key"]).pipe(
        Effect.provide(op.layer),
        Effect.provideService(HostProcess.Environment, env),
      );
      assert.deepStrictEqual(yield* reading, ["value"]);
      assertOwnFolders(op.commands[1]!, "win32", token);
      yield* fs.writeFileString(file, encrypted.slice(0, -2));
      assert.deepStrictEqual(yield* reading, [{ failed: "provider_unavailable" }]);
      assert.lengthOf(op.commands, 3);
      assert.equal(op.commands[2]?.command, windowsPowerShellPath(env));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("reads every reference in a single call", () => {
    const secrets: Record<string, string> = {
      "op://Private/Open AI/credential": "sk-a",
      "op://Private/Anthropic/key": " sk-b\n",
    };
    const op = fakeOp(injectFrom((reference) => secrets[reference]!));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read({ account }, Object.keys(secrets)), ["sk-a", " sk-b\n"]);
      assert.deepStrictEqual(
        op.invocations.map((args) => args.slice(0, 4)),
        [["--cache=false", "inject", "--account=my.1password.com", "-i"]],
      );
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("says that a field is empty", () => {
    const op = fakeOp(injectFrom((reference) => (reference === "op://V/A/key" ? " \n" : "sk-b")));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read({ account }, ["op://V/A/key", "op://V/B/key"]), [
        { failed: "not_found" },
        "sk-b",
      ]);
      assert.lengthOf(op.invocations, 1);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads the other eight of nine references when one item is gone", () => {
    const references = Array.from({ length: 9 }, (_, index) => `op://V/ITEM${index}/key`);
    const asked: Array<ReadonlyArray<string>> = [];
    const op = fakeOp((args) => {
      const wanted = askedFor(args);
      asked.push(wanted);
      return wanted.includes(references[4]!)
        ? opError("could not find items: ITEM4 in batch vault item response for vault abc")
        : injectFrom((reference) => `value of ${reference}`)(args);
    });
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* read({ account }, references),
        references.map((reference, index) =>
          index === 4 ? { failed: "not_found" } : `value of ${reference}`,
        ),
      );
      assert.deepStrictEqual(asked, [
        references,
        references.filter((reference) => reference !== references[4]),
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("leaves out what op names, one kind of failure after another", () => {
    const references = ["op://Gone/A/key", "op://V/B/key", "op://V/C/login.key", "op://V/D/key"];
    const op = fakeOp((args) => {
      const wanted = askedFor(args);
      if (wanted.includes("op://Gone/A/key"))
        return opError('"Gone" isn\'t a vault in this account.');
      if (wanted.includes("op://V/B/key"))
        return opError("could not find items: B in batch vault item response for vault abc");
      if (wanted.includes("op://V/C/login.key"))
        return opError("item 'V/C' does not have a field 'login.key'");
      return injectFrom(() => "sk-d")(args);
    });
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read({ account }, references), [
        { failed: "not_found" },
        { failed: "not_found" },
        { failed: "not_found" },
        "sk-d",
      ]);
      assert.lengthOf(op.invocations, 4);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect.each([
    ["locked", "authorization prompt dismissed, please try again"],
    ["timeout", "request timeout"],
    ["provider_unavailable", "connecting to desktop app: cannot connect"],
    ["rate_limited", "Too many requests. Your client has been rate-limited."],
  ] as const)("asks once when the whole read failed: %s", ([reason, text]) => {
    const op = fakeOp(() => opError(text));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read({ account }, ["op://V/A/key", "op://V/B/key"]), [
        { failed: reason },
        { failed: reason },
      ]);
      assert.lengthOf(op.invocations, 1);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect.each([
    ["once where someone must approve it", { account }, 1],
    ["twice where nobody is asked", localServiceAccount, 2],
  ] as const)("reads after an unknown error %s", ([_, config, injects]) => {
    const op = fakeOp((args) =>
      args.includes("inject") ? opError("something new") : { stdout: "ops_test-token" },
    );
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read(config, ["op://V/A/key", "op://V/B/key"]), [
        { failed: "unknown_error" },
        { failed: "unknown_error" },
      ]);
      assert.lengthOf(
        op.invocations.filter((args) => args.includes("inject")),
        injects,
      );
    }).pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Platform, "darwin"));
  });

  it.effect("ends a batch that does not answer, and does not ask again", () => {
    const op = fakeOp(() => ({ hang: true }));
    return Effect.gen(function* () {
      const reading = yield* read({ account }, ["op://V/A/key", "op://V/B/key"]).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("1 minute");

      assert.deepStrictEqual(yield* Fiber.join(reading), [
        { failed: "timeout" },
        { failed: "timeout" },
      ]);
      assert.lengthOf(op.invocations, 1);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect.each([
    ["darwin", "starts op by name"],
    ["win32", "looks op up on the disk first"],
  ] as const)("gives up within the read timeout when slow batches fail: %s %s", ([platform]) => {
    let item = 0;
    const op = fakeOp(() => ({
      ...opError(`could not find items: ITEM${item++} in batch vault item response for vault abc`),
      delay: "40 seconds",
    }));
    return Effect.gen(function* () {
      const reading = yield* read({ account }, [
        "op://V/ITEM0/key",
        "op://V/ITEM1/key",
        "op://V/ITEM2/key",
      ]).pipe(
        Effect.flatMap((values) =>
          Effect.map(Clock.currentTimeMillis, (endedAt) => ({ values, endedAt })),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("5 minutes");

      const { values, endedAt } = yield* Fiber.join(reading);
      assert.isAtMost(endedAt, 45_000);
      assert.deepStrictEqual(values, [
        { failed: "not_found" },
        { failed: "timeout" },
        { failed: "timeout" },
      ]);
    }).pipe(
      Effect.provide(Layer.merge(op.layer, noTemplateFile)),
      Effect.provideService(HostProcess.Platform, platform),
    );
  });

  it.effect("opens one approval window at a time, whichever account asks", () => {
    let running = 0;
    let most = 0;
    const op = fakeOp(() => {
      most = Math.max(most, (running += 1));
      return {
        ...opError("authorization prompt dismissed, please try again"),
        delay: "1 second",
        onExit: () => (running -= 1),
      };
    });
    return Effect.gen(function* () {
      const reading = yield* Effect.forEach(
        [account, OnePasswordAccount.make("work.1password.com")],
        (account) => read({ account }, ["op://V/A/key"]),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("5 seconds");

      assert.deepStrictEqual(yield* Fiber.join(reading), [
        [{ failed: "locked" }],
        [{ failed: "locked" }],
      ]);
      assert.equal(most, 1);
    }).pipe(
      Effect.provide(Layer.merge(op.layer, noTemplateFile)),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
  });

  // On Windows `op` can be a batch file, which cmd.exe starts from one line of text.
  it.live("reads through a script named op when paths hold spaces", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cs-op-test-" });
      const tools = NodePath.join(root, "My tools (1)", "1Password & CLI");
      const temp = NodePath.join(root, "Some One", "Temp");
      yield* fs.makeDirectory(tools, { recursive: true });
      yield* fs.makeDirectory(temp, { recursive: true });
      yield* isWindowsHost
        ? fs.writeFileString(
            NodePath.join(tools, "op.cmd"),
            `@echo off\r\n"${process.execPath}" "%~dp0op.cjs" %*\r\n`,
          )
        : fs.writeFileString(
            NodePath.join(tools, "op"),
            `#!/bin/sh\nexec "${process.execPath}" "\${0%/*}/op.cjs" "$@"\n`,
            { mode: 0o755 },
          );
      yield* fs.writeFileString(
        NodePath.join(tools, "op.cjs"),
        [
          "const args = process.argv.slice(2);",
          'const template = require("node:fs").readFileSync(args.pop(), "utf8");',
          'const flags = args.join("|");',
          'process.stdout.write(template.replace(/\\{\\{ (.+?) \\}\\}/g, "$1 from " + flags) + "\\n");',
        ].join("\n"),
      );
      // The person's own op would ask them to approve the read, so nothing else is on the PATH.
      vi.stubEnv("PATH", tools);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const values = yield* read({ account }, ["op://V/Open AI/key", "op://V/A/key"]).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempFileScoped: (options) => fs.makeTempFileScoped({ ...options, directory: temp }),
        }),
      );
      const flags = `--cache=false|inject|--account=${account}|-i`;
      assert.deepStrictEqual(values, [
        `op://V/Open AI/key from ${flags}`,
        `op://V/A/key from ${flags}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["darwin", "win32"] as const)(
    "uses only the host service token for unattended reads on %s",
    (platform) => {
      const reference = "op://CodeShip/Claude/API key";
      const token = "ops_test-token";
      const op = fakeOp((args) =>
        args.includes("inject") ? injectFrom(() => " key\n")(args) : { stdout: token + "\n" },
      );
      return Effect.gen(function* () {
        assert.isTrue(driver.unattended?.(localServiceAccount));
        assert.deepStrictEqual(yield* read(localServiceAccount, [reference]), [" key\n"]);
        assert.lengthOf(op.commands, 2);
        const [store, batch] = op.commands;
        assert.match(
          store!.command,
          platform === "darwin" ? /^\/usr\/bin\/security$/ : /powershell\.exe$/i,
        );
        assert.isFalse(store!.options.shell);
        if (platform === "win32") {
          assert.strictEqual(store!.options.stdin, "ignore");
          assert.isFalse(store!.options.extendEnv);
          const script = String(store!.args.at(-1));
          assert.include(script, "$PSModuleAutoLoadingPreference = 'None'");
          assert.notMatch(script, /ConvertTo-SecureString|Import-Module/i);
          assert.deepStrictEqual(store!.options.env, {
            SystemRoot: "C:\\Windows",
            LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
            PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
          });
        }
        assert.isFalse(batch!.options.extendEnv);
        assert.isFalse(batch!.options.shell);
        assertOwnFolders(batch!, platform, token);
        assert.deepStrictEqual(op.daemonBlocked, [false, platform === "darwin"]);
        assert.include(batch!.args, "--cache=false");
        assert.notInclude(JSON.stringify(op.invocations), token);
        assert.notInclude(JSON.stringify(op.invocations), "--account");
      }).pipe(
        Effect.provide(op.layer),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, {
          OP_CONNECT_TOKEN: "wrong",
          OP_SESSION_personal: "wrong",
          OP_SERVICE_ACCOUNT_TOKEN: "wrong",
          PSModulePath: "C:\\untrusted",
          LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
          SystemRoot: "C:\\Windows",
          ProgramFiles: "C:\\Program Files",
        }),
      );
    },
  );

  it.effect("asks again on the same service account, and logs no credentials", () => {
    const token = "ops_test-token";
    const op = fakeOp((args) => {
      if (args.includes("find-generic-password")) return { stdout: token };
      return askedFor(args).length === 2
        ? opError(`item 'Other/Unknown' does not have a field 'credential' ${token}`)
        : injectFrom(() => "first")(args);
    });
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* read(localServiceAccount, [
          "op://CodeShip/Claude/credential",
          "op://Other/Unknown/credential",
        ]),
        ["first", { failed: "not_found" }],
      );
      assert.lengthOf(op.commands, 3);
      for (const child of op.commands.slice(1)) {
        assertOwnFolders(child, "darwin", token);
        assert.isFalse(child.options.extendEnv);
      }
      assert.deepStrictEqual(op.daemonBlocked, [false, true, true]);
      assert.notInclude(JSON.stringify(messages), token);
      assert.notInclude(JSON.stringify(messages), "op://");
    }).pipe(
      Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
  });

  it.effect("never tries the desktop account if the host token is unavailable", () => {
    const op = fakeOp(() => ({ code: 44, stdout: "ops_partial", stderr: "private-error" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* read(localServiceAccount, ["op://CodeShip/Claude/key", "op://CodeShip/Other/key"]),
        [{ failed: "provider_unavailable" }, { failed: "provider_unavailable" }],
      );
      assert.lengthOf(op.invocations, 1);
      assert.strictEqual(op.commands[0]?.command, "/usr/bin/security");
    }).pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Platform, "darwin"));
  });

  const home = { darwin: "/Users/person", win32: "C:\\Users\\person", linux: "/home/person" };
  const onHost =
    (platform: keyof typeof home) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.HomeDirectory, home[platform]),
        Effect.provideService(HostProcess.Environment, {
          SystemRoot: "C:\\Windows",
          ProgramFiles: "C:\\Program Files",
          LOCALAPPDATA: "C:\\Users\\person\\AppData\\Local",
        }),
      );
  const tokenThenValue = (args: ReadonlyArray<string>) =>
    args.includes("inject") ? injectFrom(() => "value")(args) : { stdout: "ops_test-token" };

  const wingetPackage = "AgileBits.1Password.CLI_Microsoft.Winget.Source_8wekyb3d8bbwe";
  it.effect.each([
    ["darwin", "/usr/local/bin/op"],
    ["darwin", "/opt/homebrew/bin/op"],
    ["darwin", "/Users/person/.local/bin/op"],
    ["win32", "C:\\Program Files\\1Password CLI\\op.exe"],
    ["win32", `C:\\Program Files\\WinGet\\Packages\\${wingetPackage}\\op.exe`],
    [
      "win32",
      `C:\\Users\\person\\AppData\\Local\\Microsoft\\WinGet\\Packages\\${wingetPackage}\\op.exe`,
    ],
    ["win32", "C:\\Users\\person\\scoop\\apps\\1password-cli\\current\\op.exe"],
  ] as const)("finds the 1Password CLI on %s in %s", ([platform, binary]) => {
    const op = fakeOp(tokenThenValue, { [binary]: {} });
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read(localServiceAccount, ["op://V/Item/key"]), ["value"]);
      assert.equal(op.commands.at(-1)?.command, binary);
      assert.lengthOf(op.signatureChecks, 1);
    }).pipe(Effect.provide(op.layer), onHost(platform));
  });

  // Git Bash, for one, starts programs with the names of these variables in capitals.
  it.effect.each([
    "D:\\Programs\\1Password CLI\\op.exe",
    `D:\\Local\\Microsoft\\WinGet\\Packages\\${wingetPackage}\\op.exe`,
  ])("finds the 1Password CLI however Windows spells its variables: %s", (binary) => {
    const op = fakeOp(tokenThenValue, { [binary]: {} });
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read(localServiceAccount, ["op://V/Item/key"]), ["value"]);
      const [tokenRead, batch] = op.commands;
      assert.equal(batch?.command, binary);
      assert.deepInclude(tokenRead?.options.env, {
        SystemRoot: "D:\\Windows",
        LOCALAPPDATA: "D:\\Local",
      });
    }).pipe(
      Effect.provide(op.layer),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.HomeDirectory, home.win32),
      Effect.provideService(HostProcess.Environment, {
        WINDIR: "D:\\Windows",
        PROGRAMFILES: "D:\\Programs",
        LocalAppData: "D:\\Local",
      }),
    );
  });

  it.effect("gives the token to the first copy that 1Password signed", () => {
    const op = fakeOp(
      tokenThenValue,
      { "/usr/local/bin/op": {}, "/Users/person/.local/bin/op": {} },
      (binary) => binary !== "/usr/local/bin/op",
    );
    return Effect.gen(function* () {
      yield* read(localServiceAccount, ["op://V/Item/key"]);
      assert.deepStrictEqual(
        op.commands.map(({ command }) => command),
        ["/usr/bin/security", "/Users/person/.local/bin/op"],
      );
      assert.lengthOf(op.signatureChecks, 2);
    }).pipe(Effect.provide(op.layer), onHost("darwin"));
  });

  it.effect.each([
    ["darwin", {}],
    ["darwin", { "/Users/person/.local/bin/op": {} }],
    ["win32", {}],
    ["win32", { "C:\\Users\\person\\scoop\\apps\\1password-cli\\current\\op.exe": {} }],
  ] as const)("reads no token on %s without a copy that 1Password signed: %j", (host) => {
    const [platform, installed] = host;
    const op = fakeOp(tokenThenValue, installed, () => false);
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read(localServiceAccount, ["op://V/Item/key"]), [
        { failed: "provider_unavailable" },
      ]);
      assert.isEmpty(op.commands);
      const logged = JSON.stringify(messages);
      assert.include(logged, platform === "darwin" ? "~/.local/bin/op" : "%USERPROFILE%");
      assert.notInclude(logged, "person");
      assert.notInclude(logged, "op://");
    }).pipe(
      Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
      onHost(platform),
    );
  });

  it.effect.each([{}, { "/usr/bin/op": { uid: 1000 } }, { "/usr/bin/op": { mode: 0o775 } }])(
    "asks sudo for no copy that is missing or that others can change: %j",
    (installed) => {
      const op = fakeOp(() => ({ stdout: "unexpected" }), installed);
      return Effect.gen(function* () {
        assert.deepStrictEqual(yield* read(serviceAccount, ["op://V/Item/key"]), [
          { failed: "provider_unavailable" },
        ]);
        assert.isEmpty(op.commands);
      }).pipe(Effect.provide(op.layer), onHost("linux"));
    },
  );

  it.effect("reads each Linux service account reference with an isolated sudo invocation", () => {
    const references = ["op://CodeShip/OpenAI/key", "op://CodeShip/Anthropic/key"];
    const op = fakeOp((args) => ({
      stdout: args.at(-1) === references[0] ? " first\n" : "second",
    }));

    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read(serviceAccount, references), [" first\n", "second"]);
      assert.deepStrictEqual(
        op.commands.map(({ command, args, options }) => ({ command, args, options })),
        references.map((reference) => ({
          command: "/usr/bin/sudo",
          args: [
            "-n",
            "-u",
            "codeship-op",
            "--",
            "/usr/bin/op",
            "--cache=false",
            "read",
            "--no-newline",
            reference,
          ],
          options: {
            cwd: "/",
            env: {},
            extendEnv: false,
            forceKillAfter: "1 second" as const,
            shell: false,
          },
        })),
      );
    }).pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Platform, "linux"));
  });

  it.effect(
    "reads at most four Linux references at a time, and one that hangs for 15 seconds",
    () => {
      const references = Array.from({ length: 9 }, (_, index) => `op://V/ITEM${index}/key`);
      let running = 0;
      let most = 0;
      const op = fakeOp((args) => {
        most = Math.max(most, (running += 1));
        const reference = args.at(-1)!;
        return reference === references[0]
          ? { hang: true }
          : { stdout: reference, delay: "1 second", onExit: () => (running -= 1) };
      });
      return Effect.gen(function* () {
        const reading = yield* read(serviceAccount, references).pipe(
          Effect.flatMap((values) =>
            Effect.map(Clock.currentTimeMillis, (endedAt) => ({ values, endedAt })),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(op.spawned);
        yield* TestClock.adjust("45 seconds");

        const { values, endedAt } = yield* Fiber.join(reading);
        assert.deepStrictEqual(values, [{ failed: "timeout" }, ...references.slice(1)]);
        assert.equal(most, 4);
        assert.equal(endedAt, 15_000);
      }).pipe(Effect.provide(op.layer), onHost("linux"));
    },
  );

  it.effect("reports Linux references that it had no time to start as timed out", () => {
    const references = Array.from({ length: 13 }, (_, index) => `op://V/ITEM${index}/key`);
    const op = fakeOp(() => ({ hang: true }));
    return Effect.gen(function* () {
      const reading = yield* read(serviceAccount, references).pipe(Effect.forkChild);
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("45 seconds");
      assert.deepStrictEqual(
        yield* Fiber.join(reading),
        references.map(() => ({ failed: "timeout" as const })),
      );
      assert.lengthOf(op.invocations, 12);
    }).pipe(Effect.provide(op.layer), onHost("linux"));
  });

  it.effect("starts no more Linux reads after one that is true of all", () => {
    const references = Array.from({ length: 9 }, (_, index) => `op://V/ITEM${index}/key`);
    const op = fakeOp(() => ({
      ...opError("Too many requests. Your client has been rate-limited."),
      delay: "1 second",
    }));
    return Effect.gen(function* () {
      const reading = yield* read(serviceAccount, references).pipe(Effect.forkChild);
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(
        yield* Fiber.join(reading),
        references.map(() => ({ failed: "rate_limited" as const })),
      );
      assert.lengthOf(op.invocations, 4);
    }).pipe(Effect.provide(op.layer), onHost("linux"));
  });

  it.effect("starts no Linux read for a reference the sudo policy cannot hold", () => {
    const denied = "op://CodeShip/OpenAI/key";
    const references = [
      denied,
      "op://CodeShip/Open AI/key",
      "op://CodeShip/OpenAI/key?attribute=otp",
      "--version",
    ];
    const op = fakeOp(() => ({
      code: 1,
      stdout: "partial-value",
      stderr: "sudo: a password is required",
    }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* read(serviceAccount, references), [
        { failed: "permission_denied" },
        { failed: "invalid_reference_for_auth_mode" },
        { failed: "invalid_reference_for_auth_mode" },
        { failed: "invalid_reference_for_auth_mode" },
      ]);
      assert.deepStrictEqual(
        op.invocations.map((args) => args.at(-1)),
        [denied],
      );
    }).pipe(Effect.provide(op.layer), onHost("linux"));
  });

  it.effect("starts nothing for a sign-in method that this server cannot use", () => {
    const op = fakeOp(() => ({ stdout: "unexpected" }));
    return Effect.gen(function* () {
      const reference = "op://CodeShip/OpenAI/key";
      const hints = yield* Effect.forEach(
        [
          [serviceAccount, "darwin"],
          [localServiceAccount, "linux"],
        ] as const,
        ([config, platform]) =>
          driver.read(config, [reference]).pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.map(([outcome]) => (outcome?._tag === "Failed" ? outcome.hint : undefined)),
          ),
      );
      assert.deepStrictEqual(hints, [
        "This sign-in method needs a server on Linux.",
        "This sign-in method needs a server on macOS or Windows.",
      ]);
      assert.isEmpty(op.invocations);
    }).pipe(Effect.provide(op.layer));
  });
});
