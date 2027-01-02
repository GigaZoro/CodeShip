// @effect-diagnostics nodeBuiltinImport:off -- copies the host's own programs as the files to refuse.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { findOnePassword, runOnePassword } from "./op.ts";

/** Searches with `fill` as the only installed copy and the host's own signature check. */
const findOnly = (
  host: "darwin" | "win32",
  location: ReadonlyArray<string>,
  fill: (file: string) => void,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "cs-op-test-" });
    const file = NodePath.join(home, ...location);
    yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
    fill(file);
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    const found = yield* findOnePassword(host).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (path) => Effect.succeed(path === file),
      }),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    return { found, logged: JSON.stringify(messages) };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const wrapper = (file: string) => NodeFS.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
const copyOf = (program: string) => (file: string) => NodeFS.copyFileSync(program, file);

describe.runIf(isDarwinHost)("findOnePassword on a Mac", () => {
  it.live.each([
    ["an unsigned wrapper", wrapper],
    ["another company's program", copyOf("/usr/bin/true")],
  ] as const)("refuses %s", ([, fill]) =>
    Effect.gen(function* () {
      const { found, logged } = yield* findOnly("darwin", [".local", "bin", "op"], fill);
      assert.isUndefined(found);
      assert.include(logged, '"refused":["~/.local/bin/op"]');
    }),
  );
});

describe.runIf(isWindowsHost)("findOnePassword on Windows", () => {
  it.live.each([
    ["an unsigned wrapper", wrapper],
    ["another company's program", copyOf(windowsPowerShellPath(process.env))],
  ] as const)("refuses %s", ([, fill]) =>
    Effect.gen(function* () {
      const location = ["scoop", "apps", "1password-cli", "current", "op.exe"];
      const { found, logged } = yield* findOnly("win32", location, fill);
      assert.isUndefined(found);
      assert.include(logged, '"refused":["%USERPROFILE%');
      // A check that could not run would refuse 1Password's own program as well.
      assert.notInclude(logged, "Could not check who signed");
    }),
  );
});

const installedOnMac = [
  "/usr/local/bin/op",
  "/opt/homebrew/bin/op",
  NodePath.join(NodeOS.homedir(), ".local/bin/op"),
].find((file) => isDarwinHost && NodeFS.existsSync(file));

// Needs the 1Password CLI itself: only its own answer shows that a new version still cannot start
// the daemon that would keep the token.
describe.runIf(installedOnMac !== undefined)("runOnePassword with the installed CLI", () => {
  it.live("keeps op from starting its daemon", () =>
    Effect.gen(function* () {
      const result = yield* runOnePassword(
        {
          kind: "service-account",
          binary: installedOnMac!,
          token: Redacted.make("ops_made-up"),
        },
        "read",
        ["op://made-up/item/field"],
      );
      assert.notEqual(result.code, 0);
      assert.include(result.stderr, "couldn't start daemon");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
