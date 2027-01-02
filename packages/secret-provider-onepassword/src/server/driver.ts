import { spawnAndCollect, type CommandResult } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsVariable } from "@t3tools/shared/windowsSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ChildProcess } from "effect/process";

import {
  definition,
  isOnePasswordLinuxServiceAccountReference,
  type OnePasswordSecretProviderConfig,
} from "../shared/definition.ts";
import {
  findOnePassword,
  runOnePassword,
  runWindowsPowerShell,
  type OnePasswordAccess,
} from "./op.ts";

// Bounds a read long enough to reach for a fingerprint reader, short enough not to wedge a rebuild.
const READ_TIMEOUT = Duration.seconds(45);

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
  if (binary === undefined) return;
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
    return;
  }
  return {
    kind: "service-account",
    binary,
    token: Redacted.make(token),
  } satisfies OnePasswordAccess;
});

/** How this server reads for a source, or undefined when it cannot read the way the source asks. */
const openAccess = Effect.fn("OnePasswordDriver.openAccess")(function* (
  config: OnePasswordSecretProviderConfig,
) {
  if ("account" in config) {
    return { kind: "desktop", account: config.account } satisfies OnePasswordAccess;
  }
  const platform = yield* HostProcess.Platform;
  if (config.auth === "service-account" && (platform === "darwin" || platform === "win32")) {
    return yield* localServiceAccount(platform);
  }
  if (config.auth === "linux-service-account" && platform === "linux") {
    if ((yield* findOnePassword(platform)) === undefined) return undefined;
    return { kind: "linux-service-account" } satisfies OnePasswordAccess;
  }
  yield* Effect.logWarning("Unsupported 1Password authentication method on this server", {
    auth: config.auth,
    platform,
  });
  return undefined;
});

// A secret is passed on verbatim; surrounding whitespace can be part of it.
const nonEmpty = (value: string) => (value.trim().length > 0 ? value : undefined);

const readValue = Effect.fn("OnePasswordDriver.readValue")(function* (result: CommandResult) {
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not read secret from 1Password", {
      stage: "read",
      exitCode: result.code,
    });
    return undefined;
  }
  return nonEmpty(result.stdout);
});

const readOne = Effect.fn("OnePasswordDriver.readOne")(function* (
  access: OnePasswordAccess,
  reference: string,
) {
  if (
    access.kind === "linux-service-account" &&
    !isOnePasswordLinuxServiceAccountReference(reference)
  ) {
    return undefined;
  }
  return yield* readValue(yield* runOnePassword(access, "read", ["--no-newline", reference]));
});

// One `op inject` costs one unlock for every reference in the template. `op` ignores piped stdin
// from Node, so the template goes through a temp file. A random separator after every reference
// keeps one secret from shifting the others, and leaves any trailing newline outside the values.
const readTogether = Effect.fn("OnePasswordDriver.readTogether")(function* (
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
  if (
    result.code !== 0 ||
    values.length !== references.length ||
    trailing === undefined ||
    trailing.trim().length > 0
  ) {
    yield* Effect.logWarning("Could not batch-read secrets from 1Password", {
      stage: "inject",
      exitCode: result.code,
      references: references.length,
    });
    return undefined;
  }
  return values.map(nonEmpty);
}, Effect.scoped);

const recover = <A, E extends { readonly _tag: string }, R>(
  stage: "access" | "read" | "inject",
  effect: Effect.Effect<A | undefined, E, R>,
) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not run 1Password", { stage, error: error._tag }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  unattended: (config) => config.auth !== undefined,
  readFailureHint: (config) => {
    switch (config.auth) {
      case "service-account":
        return "This method requires macOS or Windows. Check the server’s 1Password CLI, service account token and vault reference.";
      case "linux-service-account":
        return "This method requires Linux. Check the server’s 1Password CLI, field grant and vault reference.";
      default:
        return "Check the vault reference and unlock 1Password on the server if needed.";
    }
  },
  read: Effect.fn("OnePasswordDriver.read")(function* (config, references) {
    if (references.length === 0) return [];
    // One deadline covers the batch and the fallback; a reference not read by then is unreadable.
    const values: Array<string | undefined> = references.map(() => undefined);
    const outcome = yield* Effect.gen(function* () {
      const access = yield* recover("access", openAccess(config));
      if (access === undefined) return values;
      // The sudo policy of a Linux host lets through one reference at a time.
      if (access.kind !== "linux-service-account" && references.length > 1) {
        const together = yield* recover("inject", readTogether(access, references));
        if (together !== undefined) return together;
      }
      yield* Effect.forEach(
        references,
        (reference, index) =>
          recover("read", readOne(access, reference)).pipe(
            Effect.map((value) => {
              values[index] = value;
            }),
          ),
        { discard: true },
      );
      return values;
    }).pipe(Effect.scoped, Effect.timeoutOption(READ_TIMEOUT));
    if (Option.isSome(outcome)) return outcome.value;
    yield* Effect.logWarning("1Password did not answer in time", {
      references: references.length,
    });
    return values;
  }),
});
