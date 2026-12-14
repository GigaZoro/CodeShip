// @effect-diagnostics nodeBuiltinImport:off - CLI integration uses temporary Node paths.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import { vi } from "vite-plus/test";

import { cli } from "../binCli.ts";
import { WindowsPackageVirtualizationError } from "../windowsPackageVirtualization.ts";

const hooks = vi.hoisted(() => ({
  redirected: undefined as
    | { readonly packageFamilyName: string; readonly folder: string }
    | undefined,
}));

vi.mock("@t3tools/shared/windowsPackageVirtualization", () => ({
  detectWindowsPackageVirtualization: () => hooks.redirected,
}));
// A start that gets past the check dies here, before it resolves config or creates its home.
vi.mock("../server.ts", () => {
  throw new Error("server import reached");
});

const isRefusal = Schema.is(WindowsPackageVirtualizationError);

const runServe = (baseDir: string, platform: NodeJS.Platform) =>
  Command.runWith(cli, { version: "0.0.0" })(["serve", "--base-dir", baseDir]).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer)),
    Effect.exit,
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server command in a Windows package's AppData redirection",
  (it) => {
    it.effect("refuses before it loads the server or creates its home", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-package-redirect-" });
        const baseDir = NodePath.join(root, "state");
        hooks.redirected = {
          packageFamilyName: "Claude_pzs8sxrjxfjjc",
          folder: "C:\\Users\\Admin\\AppData",
        };

        const exit = yield* runServe(baseDir, "win32");

        assert.isFalse(Exit.hasDies(exit));
        const error = Option.getOrUndefined(Exit.findErrorOption(exit));
        assert.deepInclude(error, {
          _tag: "WindowsPackageVirtualizationError",
          packageFamilyName: "Claude_pzs8sxrjxfjjc",
          folder: "C:\\Users\\Admin\\AppData",
        });
        assert.match(
          String(error?.message),
          /Windows redirects C:\\Users\\Admin\\AppData into the private storage of the app Claude_pzs8sxrjxfjjc/,
        );
        // Printed as the CLI's answer rather than a crash.
        assert.strictEqual(
          isRefusal(error) ? error[CliError.userMessage] : undefined,
          error?.message,
        );
        assert.isFalse(yield* fs.exists(baseDir));
      }),
    );

    it.effect.each([
      {
        name: "on Windows when nothing redirects its AppData",
        platform: "win32",
        redirected: undefined,
      },
      {
        name: "without the check off Windows",
        platform: "linux",
        redirected: { packageFamilyName: "Claude_pzs8sxrjxfjjc", folder: "/home/admin" },
      },
    ] as const)("starts $name", ({ platform, redirected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-package-redirect-" });
        hooks.redirected = redirected;

        const exit = yield* runServe(NodePath.join(root, "state"), platform);

        assert.isTrue(Exit.isFailure(exit));
        assert.match(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "", /server import reached/);
      }),
    );
  },
);
