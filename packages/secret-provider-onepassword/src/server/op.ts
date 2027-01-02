import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeResolvedCommand, resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ChildProcess } from "effect/process";

import type { OnePasswordAccount } from "../shared/definition.ts";

// Only this file starts the 1Password CLI (the lint rule t3code/no-raw-onepassword), so every
// copy that gets a credential was found and checked here.

/** How a read reaches 1Password. */
export type OnePasswordAccess =
  | { readonly kind: "desktop"; readonly account: OnePasswordAccount }
  | {
      readonly kind: "service-account";
      readonly binary: string;
      readonly token: Redacted.Redacted<string>;
    }
  | { readonly kind: "linux-service-account" };

type OnePasswordHost = "darwin" | "win32" | "linux";

// The host administrator's sudo policy names this path, so no other copy can get the credential.
const LINUX_BINARY = "/usr/bin/op";
const SUDO_BINARY = "/usr/bin/sudo";

// Written the way the user guide and the log show them, without the person's home folder. winget
// links to its package from another folder only when it may create links.
const INSTALL_LOCATIONS: Readonly<Record<OnePasswordHost, ReadonlyArray<string>>> = {
  darwin: ["/usr/local/bin/op", "/opt/homebrew/bin/op", "~/.local/bin/op"],
  win32: [
    String.raw`%ProgramFiles%\1Password CLI\op.exe`,
    String.raw`%ProgramFiles%\WinGet\Packages\AgileBits.1Password.CLI_Microsoft.Winget.Source_8wekyb3d8bbwe\op.exe`,
    String.raw`%LOCALAPPDATA%\Microsoft\WinGet\Packages\AgileBits.1Password.CLI_Microsoft.Winget.Source_8wekyb3d8bbwe\op.exe`,
    String.raw`%USERPROFILE%\scoop\apps\1password-cli\current\op.exe`,
  ],
  linux: [LINUX_BINARY],
};

const MAC_SIGNATURE =
  '=anchor apple generic and certificate leaf[subject.OU] = "2BUA8C4S2C"'; /* AgileBits Inc. */

// Windows PowerShell could not load its security module by name on one machine (AB#12497), so the
// script imports that module's assembly itself.
const WINDOWS_SIGNATURE = [
  "$ErrorActionPreference = 'Stop'",
  "$PSModuleAutoLoadingPreference = 'None'",
  "Import-Module -Assembly ([System.Reflection.Assembly]::Load('Microsoft.PowerShell.Security, Version=3.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35'))",
  "$signature = Get-AuthenticodeSignature -LiteralPath $env:CODESHIP_OP",
  "if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'Agilebits') { [Console]::Out.Write('refused'); exit 1 }",
  "[Console]::Out.Write('accepted')",
].join("; ");

const windowsRoot = (env: NodeJS.ProcessEnv) =>
  env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";

/**
 * Runs a Windows PowerShell script with nothing of the server's environment but what `variables`
 * names.
 */
export const runWindowsPowerShell = Effect.fn("OnePassword.runWindowsPowerShell")(function* (
  script: string,
  variables: Readonly<Record<string, string | undefined>>,
) {
  const env = yield* HostProcess.Environment;
  const systemRoot = windowsRoot(env);
  const binary = windowsPowerShellPath(env);
  return yield* spawnAndCollect(
    binary,
    ChildProcess.make(binary, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      cwd: systemRoot,
      stdin: "ignore",
      env: {
        SystemRoot: systemRoot,
        ...variables,
        PSModulePath: windowsSystem32Path(env, String.raw`WindowsPowerShell\v1.0\Modules`),
      },
      extendEnv: false,
      shell: false,
    }),
  );
});

// It tells 1Password's program from a wrapper or another program of that name. Someone who can
// write to the person's own folders can read the person's stored token without it.
const isTrusted = Effect.fn("OnePassword.isTrusted")(function* (
  host: OnePasswordHost,
  binary: string,
) {
  switch (host) {
    case "darwin": {
      const codesign = "/usr/bin/codesign";
      const result = yield* spawnAndCollect(
        codesign,
        ChildProcess.make(codesign, ["--verify", "--strict", "-R", MAC_SIGNATURE, binary], {
          cwd: "/",
          env: {},
          extendEnv: false,
          shell: false,
        }),
      );
      return result.code === 0;
    }
    case "win32": {
      const result = yield* runWindowsPowerShell(WINDOWS_SIGNATURE, { CODESHIP_OP: binary });
      if (result.code !== 0 && result.stdout !== "refused") {
        yield* Effect.logWarning("Could not check who signed the 1Password CLI", {
          exitCode: result.code,
        });
      }
      return result.code === 0 && result.stdout === "accepted";
    }
    case "linux": {
      const info = yield* (yield* FileSystem.FileSystem).stat(binary);
      const othersCanWrite = (info.mode & 0o022) !== 0;
      return Option.contains(info.uid, 0) && !othersCanWrite;
    }
  }
});

/** The first installed copy that 1Password signed (macOS, Windows) or only root can change (Linux). */
export const findOnePassword = Effect.fn("OnePassword.find")(function* (host: OnePasswordHost) {
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const folders: Readonly<Record<string, string | undefined>> = {
    "~": home,
    "%USERPROFILE%": home,
    "%LOCALAPPDATA%": env.LOCALAPPDATA,
    "%ProgramFiles%": env.ProgramFiles || "C:\\Program Files",
  };
  const searched = INSTALL_LOCATIONS[host];
  const refused: Array<string> = [];
  for (const location of searched) {
    const [start = ""] = location.split(/[\\/]/, 1);
    const folder = start === "" ? "" : folders[start];
    if (folder === undefined) continue;
    const binary = folder + location.slice(start.length);
    if (!(yield* fs.exists(binary))) continue;
    if (yield* isTrusted(host, binary)) return binary;
    refused.push(location);
  }
  yield* Effect.logWarning("Found no 1Password CLI to trust", { searched, refused });
  return undefined;
});

/**
 * op looks in its home for the 1Password app's settings, which macOS guards with a question that
 * nobody may be there to answer, so each run gets a home, settings and temp folder of its own.
 */
const ownFolder = Effect.fn("OnePassword.ownFolder")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cs-op-" });
  if (platform === "win32") {
    const env = {
      SystemRoot: windowsRoot(yield* HostProcess.Environment),
      USERPROFILE: directory,
      APPDATA: directory,
      LOCALAPPDATA: directory,
      TEMP: directory,
      TMP: directory,
    };
    return { directory, env };
  }
  // Even without its cache, op starts a daemon that outlives it in a process group of its own and
  // keeps the token in its environment, which every program of the person can read. op reads
  // without that daemon when it cannot write the daemon's pid file, and a folder in its place
  // sees to that. op for Windows has no such daemon.
  const daemonFolder = `com.agilebits.op.${yield* HostProcess.UserId}`;
  yield* fs.makeDirectory(`${directory}/${daemonFolder}/op-daemon.pid`, {
    recursive: true,
    mode: 0o700,
  });
  return { directory, env: { HOME: directory, TMPDIR: directory } };
});

/** Starts op without its long-lived cache, and keeps nothing that op writes. */
export const runOnePassword = Effect.fn("OnePassword.run")(function* (
  access: OnePasswordAccess,
  command: "read" | "inject",
  args: ReadonlyArray<string>,
) {
  switch (access.kind) {
    case "desktop": {
      const op = "op";
      const resolved = yield* resolveSpawnCommand(op, [
        "--cache=false",
        command,
        `--account=${access.account}`,
        ...args,
      ]);
      return yield* spawnAndCollect(op, makeResolvedCommand(resolved));
    }
    case "service-account": {
      const { directory, env } = yield* ownFolder();
      return yield* spawnAndCollect(
        access.binary,
        ChildProcess.make(
          access.binary,
          ["--cache=false", "--config", directory, command, ...args],
          {
            cwd: directory,
            env: { ...env, OP_SERVICE_ACCOUNT_TOKEN: Redacted.value(access.token) },
            extendEnv: false,
            shell: false,
          },
        ),
      );
    }
    case "linux-service-account":
      // Only the exact per-field command may receive the credential from sudo policy.
      return yield* spawnAndCollect(
        SUDO_BINARY,
        ChildProcess.make(
          SUDO_BINARY,
          ["-n", "-u", "codeship-op", "--", LINUX_BINARY, "--cache=false", command, ...args],
          { cwd: "/", env: {}, extendEnv: false, shell: false },
        ),
      );
  }
}, Effect.scoped);
