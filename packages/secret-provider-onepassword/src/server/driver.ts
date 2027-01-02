import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  defineSecretProviderDriver,
  type SecretReadFailure,
  type SecretReadFailureReason,
  type SecretReadOutcome,
} from "@t3tools/secret-provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsVariable } from "@t3tools/shared/windowsSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess } from "effect/process";

import {
  definition,
  ONE_PASSWORD_AUTH_MODES,
  onePasswordAuth,
  type OnePasswordAuth,
  type OnePasswordSecretProviderConfig,
} from "../shared/definition.ts";
import {
  cliNotStarted,
  diagnose,
  emptyField,
  noAnswerInTime,
  noToken,
  noTrustedCli,
  unknownError,
  unsupportedPlatform,
} from "./failures.ts";
import {
  findOnePassword,
  runOnePassword,
  runWindowsPowerShell,
  type OnePasswordAccess,
} from "./op.ts";

// Bounds a read long enough to reach for a fingerprint reader, short enough not to wedge a rebuild.
const READ_TIMEOUT = Duration.seconds(45);

// A Linux host starts one command per reference. One that hangs leaves the others their time.
const LINUX_READ_TIMEOUT = Duration.seconds(15);
const LINUX_CONCURRENT_READS = 4;

// 1Password shows one approval window at a time, whichever account asks. AB#24372 removes this
// with the desktop sign-in.
const approvalWindow = Semaphore.makeUnsafe(1);

// ConvertFrom-SecureString writes hex-encoded CurrentUser DPAPI bytes on Windows.
// Read them without depending on Microsoft.PowerShell.Security module autoloading.
const WINDOWS_TOKEN_READ = [
  "$ErrorActionPreference = 'Stop'",
  "$PSModuleAutoLoadingPreference = 'None'",
  "[void][System.Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
  "$file = [IO.Path]::Combine($env:LOCALAPPDATA, 'codeship-1password\\service-account.dpapi')",
  "$hex = [IO.File]::ReadAllText($file).Trim()",
  "if ($hex -notmatch '^(?:[0-9a-f]{2})+$') { exit 1 }",
  "$bytes = [byte[]]::new($hex.Length / 2)",
  "for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring(2 * $i, 2), 16) }",
  "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Text.Encoding]::Unicode.GetString($plain))",
].join("; ");

// Keep the host credential out of settings, the server environment and all provider processes.
const localServiceAccount = Effect.fn("OnePasswordDriver.localServiceAccount")(function* (
  platform: "darwin" | "win32",
) {
  const binary = yield* findOnePassword(platform);
  if (binary === undefined) return noTrustedCli;
  const env = yield* HostProcess.Environment;
  const security = "/usr/bin/security";
  const result =
    platform === "darwin"
      ? yield* spawnAndCollect(
          security,
          ChildProcess.make(
            security,
            ["find-generic-password", "-s", "codeship-1password", "-a", "service-account", "-w"],
            { cwd: "/", env: {}, extendEnv: false, shell: false },
          ),
        )
      : yield* runWindowsPowerShell(WINDOWS_TOKEN_READ, {
          LOCALAPPDATA: windowsVariable(env, "LOCALAPPDATA"),
        });
  const token = result.stdout.trim();
  if (result.code !== 0 || !/^ops_\S+$/.test(token)) {
    yield* Effect.logWarning("Could not read the 1Password service account token from the host", {
      exitCode: result.code,
    });
    return noToken;
  }
  return {
    kind: "service-account",
    binary,
    token: Redacted.make(token),
  } satisfies OnePasswordAccess;
});

/** How this server reads for a source, or why it cannot read the way the source asks. */
const openAccess = Effect.fn("OnePasswordDriver.openAccess")(function* (
  config: OnePasswordSecretProviderConfig,
) {
  if (config.auth === undefined) {
    return { kind: "desktop", account: config.account } satisfies OnePasswordAccess;
  }
  const platform = yield* HostProcess.Platform;
  if (config.auth === "service-account" && (platform === "darwin" || platform === "win32")) {
    return yield* localServiceAccount(platform);
  }
  if (config.auth === "linux-service-account" && platform === "linux") {
    return (yield* findOnePassword(platform)) === undefined
      ? noTrustedCli
      : ({ kind: "linux-service-account" } satisfies OnePasswordAccess);
  }
  return unsupportedPlatform(config.auth);
});

// A secret is passed on verbatim; surrounding whitespace can be part of it.
const outcomeOf = (value: string): SecretReadOutcome =>
  value.trim().length > 0 ? { _tag: "Resolved", value } : emptyField;

const orNotStarted = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not run 1Password", { error: error._tag }).pipe(
        Effect.as(cliNotStarted),
      ),
    ),
  );

const isFailure = (result: object): result is SecretReadFailure => "_tag" in result;

/** Keeps what a read has settled so far, so a deadline takes nothing back. */
type Settle = (references: ReadonlyArray<string>, outcome: SecretReadOutcome) => void;

// One `op inject` costs one unlock and one request for every reference in the template. `op`
// ignores piped stdin from Node, so the template goes through a temp file. A random separator
// after every reference keeps one secret from shifting the others, and leaves any trailing
// newline outside the values.
const inject = Effect.fn("OnePasswordDriver.inject")(function* (
  access: OnePasswordAccess,
  references: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const separator = `__t3-secret-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}__`;
  const templatePath = yield* fileSystem.makeTempFileScoped({ prefix: "t3code-op-inject-" });
  yield* fileSystem.writeFileString(
    templatePath,
    references.map((reference) => `{{ ${reference} }}${separator}`).join(""),
  );
  const result = yield* runOnePassword(access, "inject", ["-i", templatePath]);
  const values = result.stdout.split(separator);
  const trailing = values.pop();
  return {
    stderr: result.stderr,
    values:
      result.code === 0 && values.length === references.length && trailing?.trim() === ""
        ? values
        : undefined,
  };
}, Effect.scoped);

// op fails the whole batch for one bad reference, and names it. Without the ones it named, the
// batch is asked again. Any other failure would only repeat, and could open one approval window
// after another, so it ends the read. Only an unattended read tries an unknown failure once more.
const readTogether = Effect.fn("OnePasswordDriver.readTogether")(function* (
  auth: OnePasswordAuth,
  access: OnePasswordAccess,
  references: ReadonlyArray<string>,
  settle: Settle,
) {
  let pending = references;
  let triesLeft = ONE_PASSWORD_AUTH_MODES[auth].unattended ? 1 : 0;
  while (pending.length > 0) {
    const result = yield* orNotStarted(inject(access, pending));
    if (isFailure(result)) return settle(pending, result);
    if (result.values !== undefined) {
      result.values.forEach((value, index) => settle([pending[index]!], outcomeOf(value)));
      return;
    }
    const { failure, references: named } = diagnose(auth, result.stderr, pending);
    if (named !== undefined) {
      settle(named, failure);
      pending = pending.filter((reference) => !named.includes(reference));
    } else if (failure === unknownError && triesLeft > 0) {
      triesLeft -= 1;
    } else {
      return settle(pending, failure);
    }
  }
});

// What op reports with these is true of every reference, so none of the rest is started.
const ENDS_THE_READ: ReadonlySet<SecretReadFailureReason> = new Set([
  "locked",
  "timeout",
  "provider_unavailable",
  "rate_limited",
]);

// The sudo policy of a Linux host lets through one reference at a time.
const readEach = Effect.fn("OnePasswordDriver.readEach")(function* (
  auth: OnePasswordAuth,
  access: OnePasswordAccess,
  references: ReadonlyArray<string>,
  settle: Settle,
) {
  let ended: SecretReadFailure | undefined;
  const readOne = Effect.fn("OnePasswordDriver.readOne")(function* (reference: string) {
    const result = yield* orNotStarted(runOnePassword(access, "read", ["--no-newline", reference]));
    if (!isFailure(result) && result.code === 0) return outcomeOf(result.stdout);
    const failure = isFailure(result) ? result : diagnose(auth, result.stderr, [reference]).failure;
    if (ENDS_THE_READ.has(failure.reason)) ended ??= failure;
    return failure;
  });
  yield* Effect.forEach(
    references,
    (reference) =>
      Effect.suspend(() =>
        ended === undefined
          ? readOne(reference).pipe(
              Effect.timeoutOrElse({
                duration: LINUX_READ_TIMEOUT,
                orElse: () => Effect.succeed(noAnswerInTime(auth)),
              }),
            )
          : Effect.succeed(ended),
      ).pipe(Effect.map((outcome) => settle([reference], outcome))),
    { concurrency: LINUX_CONCURRENT_READS, discard: true },
  );
});

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  unattended: (config) => ONE_PASSWORD_AUTH_MODES[onePasswordAuth(config)].unattended,
  read: Effect.fn("OnePasswordDriver.read")(function* (config, references) {
    const auth = onePasswordAuth(config);
    const mode = ONE_PASSWORD_AUTH_MODES[auth];
    const outcomes = new Map<string, SecretReadOutcome>();
    const settle: Settle = (settled, outcome) => {
      for (const reference of settled) outcomes.set(reference, outcome);
    };
    const read = Effect.gen(function* () {
      const access = yield* orNotStarted(openAccess(config));
      if (isFailure(access)) return settle(references, access);
      yield* mode.supportsInject
        ? readTogether(auth, access, references, settle)
        : readEach(auth, access, references, settle);
    }).pipe(Effect.timeoutOption(READ_TIMEOUT));
    yield* mode.unattended ? read : approvalWindow.withPermits(1)(read);
    return references.map((reference) => outcomes.get(reference) ?? noAnswerInTime(auth));
  }),
});
