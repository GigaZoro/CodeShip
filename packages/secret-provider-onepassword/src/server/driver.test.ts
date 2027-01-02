// @effect-diagnostics nodeBuiltinImport:off -- the fake `op` reads the template the driver wrote.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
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

import { OnePasswordAccount } from "../shared/definition.ts";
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

// Answers `op inject` by substituting each `{{ reference }}` in the template file it was handed.
const injectFrom =
  (secrets: Readonly<Record<string, string>>) =>
  (args: ReadonlyArray<string>): OpResult => {
    const template = NodeFS.readFileSync(args[args.indexOf("-i") + 1]!, "utf8");
    return { stdout: template.replace(/\{\{ (\S+) \}\}/g, (_, reference) => secrets[reference]!) };
  };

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
        if (args.includes("read")) return { stdout: "value" };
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
      const read = driver
        .read(localServiceAccount, ["op://Vault/Item/key"])
        .pipe(Effect.provide(op.layer), Effect.provideService(HostProcess.Environment, env));
      assert.deepStrictEqual(yield* read, ["value"]);
      assertOwnFolders(op.commands[1]!, "win32", token);
      yield* fs.writeFileString(file, encrypted.slice(0, -2));
      assert.deepStrictEqual(yield* read, [undefined]);
      assert.lengthOf(op.commands, 3);
      assert.equal(op.commands[2]?.command, windowsPowerShellPath(env));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it("offers recovery for the configured authentication method", () => {
    assert.match(driver.readFailureHint?.({ account }) ?? "", /unlock/i);
    assert.match(
      driver.readFailureHint?.(localServiceAccount) ?? "",
      /macOS.*Windows.*CLI.*token/i,
    );
    assert.match(driver.readFailureHint?.(serviceAccount) ?? "", /Linux.*field grant/i);
    assert.isUndefined(driver.readFailureHint?.({ auth: "unknown" }));
  });

  it.effect("reads one reference from the account", () => {
    const op = fakeOp(() => ({ stdout: "sk-live" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ account }, ["op://Private/OpenAI/credential"]), [
        "sk-live",
      ]);
      assert.deepStrictEqual(op.invocations, [
        [
          "--cache=false",
          "read",
          "--account=my.1password.com",
          "--no-newline",
          "op://Private/OpenAI/credential",
        ],
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads a failed reference as undefined", () => {
    const op = fakeOp(() => ({ code: 1, stderr: "[ERROR] account is locked" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ account }, ["op://Private/OpenAI/credential"]), [
        undefined,
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads every reference in a single call", () => {
    const op = fakeOp(
      injectFrom({
        "op://Private/OpenAI/credential": "sk-a",
        "op://Private/Anthropic/key": " sk-b\n",
      }),
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ account }, [
        "op://Private/OpenAI/credential",
        "op://Private/Anthropic/key",
      ]);

      assert.deepStrictEqual(values, ["sk-a", " sk-b\n"]);
      assert.strictEqual(op.invocations.length, 1);
      assert.deepStrictEqual(op.invocations[0]?.slice(0, 3), [
        "--cache=false",
        "inject",
        "--account=my.1password.com",
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("falls back to one read at a time when the batch fails", () => {
    const op = fakeOp((args) =>
      args.includes("inject")
        ? { code: 1, stderr: '[ERROR] could not resolve "op://Private/Gone/key"' }
        : args.at(-1) === "op://Private/Gone/key"
          ? { code: 1, stderr: "[ERROR] item not found" }
          : { stdout: "sk-a" },
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ account }, [
        "op://Private/OpenAI/credential",
        "op://Private/Gone/key",
      ]);

      assert.deepStrictEqual(values, ["sk-a", undefined]);
      assert.strictEqual(op.invocations.length, 3);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("does not read one at a time after the batch times out", () => {
    const op = fakeOp(() => ({ hang: true }));
    return Effect.gen(function* () {
      const reading = yield* driver
        .read({ account }, ["op://Private/OpenAI/credential", "op://Private/Anthropic/key"])
        .pipe(Effect.forkChild);
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("1 minute");

      assert.deepStrictEqual(yield* Fiber.join(reading), [undefined, undefined]);
      assert.strictEqual(op.invocations.length, 1);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("gives up within the read timeout when a slow batch fails", () => {
    const op = fakeOp((args) =>
      args.includes("inject")
        ? { code: 1, delay: "40 seconds" }
        : { stdout: "sk-a", delay: "40 seconds" },
    );
    // Keeps the temp template off real disk I/O so the virtual clock alone drives the read.
    const templateFile = FileSystem.layerNoop({
      makeTempFileScoped: () => Effect.succeed("/template"),
      writeFileString: () => Effect.void,
    });
    return Effect.gen(function* () {
      const reading = yield* driver
        .read({ account }, ["op://Private/OpenAI/credential", "op://Private/Anthropic/key"])
        .pipe(Effect.andThen(Clock.currentTimeMillis), Effect.forkChild);
      yield* TestClock.adjust("5 minutes");

      assert.isAtMost(yield* Fiber.join(reading), 45_000);
    }).pipe(Effect.provide(Layer.merge(op.layer, templateFile)));
  });

  it.effect.each(["darwin", "win32"] as const)(
    "uses only the host service token for unattended reads on %s",
    (platform) => {
      const reference = "op://CodeShip/Claude/API key";
      const token = "ops_test-token";
      const op = fakeOp((args) =>
        args.includes("read") ? { stdout: " key\n" } : { stdout: token + "\n" },
      );
      return Effect.gen(function* () {
        assert.isTrue(driver.unattended?.(localServiceAccount));
        assert.deepStrictEqual(yield* driver.read(localServiceAccount, [reference]), [" key\n"]);
        assert.lengthOf(op.commands, 2);
        const [store, read] = op.commands;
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
        assert.isFalse(read!.options.extendEnv);
        assert.isFalse(read!.options.shell);
        assertOwnFolders(read!, platform, token);
        assert.deepStrictEqual(op.daemonBlocked, [false, platform === "darwin"]);
        assert.include(read!.args, "--cache=false");
        assert.equal(read!.args.at(-1), reference);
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

  it.effect(
    "keeps a partial batch on the same service account without prompting or logging credentials",
    () => {
      const references = ["op://CodeShip/Claude/credential", "op://Other/Unknown/credential"];
      const token = "ops_test-token";
      const op = fakeOp((args) => {
        if (args.includes("find-generic-password")) return { stdout: token };
        if (args.at(-1) === references[0]) return { stdout: "first" };
        return { code: 1, stdout: "partial", stderr: token };
      });
      const messages: unknown[] = [];
      const logger = Logger.make(({ message }) => messages.push(message));
      return Effect.gen(function* () {
        assert.deepStrictEqual(yield* driver.read(localServiceAccount, references), [
          "first",
          undefined,
        ]);
        assert.lengthOf(op.commands, 4);
        for (const child of op.commands.slice(1)) {
          assertOwnFolders(child, "darwin", token);
          assert.isFalse(child.options.extendEnv);
        }
        assert.deepStrictEqual(op.daemonBlocked, [false, true, true, true]);
        assert.notInclude(JSON.stringify(messages), token);
        assert.notInclude(JSON.stringify(messages), "op://");
      }).pipe(
        Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    },
  );

  it.effect("never tries the desktop account if the host token is unavailable", () => {
    const op = fakeOp(() => ({ code: 44, stdout: "ops_partial", stderr: "private-error" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* driver.read(localServiceAccount, [
          "op://CodeShip/Claude/key",
          "op://CodeShip/Other/key",
        ]),
        [undefined, undefined],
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
    args.includes("read") ? { stdout: "value" } : { stdout: "ops_test-token" };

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
      assert.deepStrictEqual(yield* driver.read(localServiceAccount, ["op://V/Item/key"]), [
        "value",
      ]);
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
      yield* driver.read(localServiceAccount, ["op://V/Item/key"]);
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
      assert.deepStrictEqual(yield* driver.read(localServiceAccount, ["op://V/Item/key"]), [
        undefined,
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
        assert.deepStrictEqual(yield* driver.read(serviceAccount, ["op://V/Item/key"]), [
          undefined,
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
      const values = yield* driver.read(serviceAccount, references);

      assert.deepStrictEqual(values, [" first\n", "second"]);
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

  it.effect("leaves denied or invalid Linux service account reads unresolved", () => {
    const op = fakeOp(() => ({ code: 1, stdout: "partial-value", stderr: "private-error" }));
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    const deniedReference = "op://CodeShip/OpenAI/key";

    return Effect.gen(function* () {
      const values = yield* driver.read(serviceAccount, [
        deniedReference,
        "op://CodeShip/Open AI/key",
        "op://CodeShip/OpenAI/key?attribute=otp",
        "--version",
      ]);

      assert.deepStrictEqual(values, [undefined, undefined, undefined, undefined]);
      assert.deepStrictEqual(
        op.invocations.map((args) => args.at(-1)),
        [deniedReference],
      );
      assert.include(JSON.stringify(messages), "Could not read secret from 1Password");
      assert.notInclude(JSON.stringify(messages), deniedReference);
      assert.notInclude(JSON.stringify(messages), "partial-value");
      assert.notInclude(JSON.stringify(messages), "private-error");
    }).pipe(
      Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
      Effect.provideService(HostProcess.Platform, "linux"),
    );
  });

  it.effect("keeps Linux field grants separate from local service credentials", () => {
    const op = fakeOp(() => ({ stdout: "unexpected" }));
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));

    return Effect.gen(function* () {
      const values = yield* driver.read(serviceAccount, ["op://CodeShip/OpenAI/key"]);
      assert.deepStrictEqual(
        yield* driver
          .read(localServiceAccount, ["op://CodeShip/OpenAI/key"])
          .pipe(Effect.provideService(HostProcess.Platform, "linux")),
        [undefined],
      );

      assert.deepStrictEqual(values, [undefined]);
      assert.isEmpty(op.invocations);
      assert.lengthOf(messages, 2);
      assert.include(JSON.stringify(messages), "darwin");
      assert.include(JSON.stringify(messages), "linux-service-account");
      assert.notInclude(JSON.stringify(messages), "op://");
    }).pipe(
      Effect.provide(Layer.merge(op.layer, Logger.layer([logger], { mergeWithExisting: false }))),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
  });
});
