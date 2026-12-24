// @effect-diagnostics nodeBuiltinImport:off - runs the shells a scenario's server would start.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { listLoginShellCandidates, readEnvironmentFromLoginShell } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { prepareHome } from "./start-app.ts";

const isPosixHost = HostProcess.Platform.defaultValue() !== "win32";

/** A scenario's environment, and a shell whose profile puts the machine's own folder first. */
const prepare = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const home = path.join(root, "home");
  const machineShell = path.join(root, "machine-shell");
  yield* fs.writeFileString(
    machineShell,
    '#!/bin/sh\nPATH="/machine/bin:$PATH"\nexport PATH\nexec /bin/sh -c "$2"\n',
    { mode: 0o755 },
  );
  const env: NodeJS.ProcessEnv = yield* prepareHome(home);
  const [shell = ""] = listLoginShellCandidates("darwin", env.SHELL, machineShell);
  return { bin: path.join(home, "bin"), env, shell };
}).pipe(Effect.provide(NodeServices.layer));

it.effect.runIf(isPosixHost)("a server's login shell keeps a scenario's own commands first", () =>
  Effect.gen(function* () {
    const { bin, env, shell } = yield* prepare;

    const login = readEnvironmentFromLoginShell(shell, ["PATH"], (file, args, options) =>
      NodeChildProcess.execFileSync(file, [...args], { ...options, env }),
    );

    assert.equal(login.PATH, env.PATH);
    assert.equal(env.PATH?.split(":")[0], bin);
  }).pipe(Effect.scoped),
);

it.effect.runIf(isPosixHost)("a scenario's terminal is a bash that keeps its commands first", () =>
  Effect.gen(function* () {
    const { env, shell } = yield* prepare;

    // On macOS a terminal is a login shell, for which the machine's profile sets PATH.
    const output = NodeChildProcess.execFileSync(
      shell,
      ["-l", "-c", 'printf "%s\\n" "$PATH" "$BASH_VERSION"'],
      { encoding: "utf8", env, timeout: 10_000 },
    );

    const [searchPath, version = ""] = output.split("\n");
    assert.equal(searchPath, env.PATH);
    assert.match(version, /^\d+\./);
  }).pipe(Effect.scoped),
);
