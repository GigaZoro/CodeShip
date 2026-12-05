// @effect-diagnostics nodeBuiltinImport:off - Runs the script as the release workflow does.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

describe("smoke-cli-archive command", () => {
  // release-desktop.yml passes --expect-codex-metadata only when the build staged that metadata.
  it("runs without --expect-codex-metadata", () => {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        NodeURL.fileURLToPath(new URL("./smoke-cli-archive.ts", import.meta.url)),
        "--archive",
        "missing-archive.tar.gz",
        "--expect-version",
        "0.0.0",
      ],
      { encoding: "utf8", timeout: 60_000, windowsHide: true },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).not.toContain("Missing required flag");
    expect(output).toContain("while extracting the archive");
  });
});
