import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { writePowerShellScript } from "./powerShellScript.ts";

describe("writePowerShellScript", () => {
  it.effect("starts the script with the UTF-8 BOM so Windows PowerShell reads it as UTF-8", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-powershell-" });
      const scriptPath = path.join(directory, "command.ps1");
      const text = "Set-Location -LiteralPath 'C:\\café\\日本'\r\n";

      yield* writePowerShellScript(fileSystem, scriptPath, text);

      const bytes = yield* fileSystem.readFile(scriptPath);
      assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.strictEqual(
        new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes),
        `\uFEFF${text}`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
