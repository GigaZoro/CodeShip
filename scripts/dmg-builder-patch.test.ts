// @effect-diagnostics nodeBuiltinImport:off - Runs the installed dmg-builder against a stand-in dmgbuild.
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DmgOptions } from "app-builder-lib";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

type DmgBuilder = {
  readonly customizeDmg: (options: {
    readonly appPath: string;
    readonly artifactPath: string;
    readonly volumeName: string;
    readonly specification: DmgOptions;
    readonly packager: object;
  }) => Promise<boolean>;
};

/** The dmg-builder that apps/desktop's electron-builder packages with. */
const loadDmgBuilder = () => {
  const desktopRequire = NodeModule.createRequire(
    NodePath.join(import.meta.dirname, "../apps/desktop/package.json"),
  );
  return NodeModule.createRequire(desktopRequire.resolve("electron-builder/package.json"))(
    "dmg-builder",
  ) as DmgBuilder;
};

// The stand-in dmgbuild is a shell script.
describe.skipIf(isWindowsHost)("patched dmg-builder", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lets dmgbuild wait for a disk image that stays busy", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-dmg-builder-"));
    try {
      const dmgbuild = NodePath.join(root, "dmgbuild");
      const received = NodePath.join(root, "arguments");
      await NodeFSP.writeFile(dmgbuild, `#!/bin/sh\nprintf '%s\\n' "$@" > '${received}'\n`, {
        mode: 0o755,
      });
      vi.stubEnv("CUSTOM_DMGBUILD_PATH", dmgbuild);
      // electron-builder locks a file in the temp folder it loads with. In the shared one, this test
      // would wait for any packaging run on the machine.
      vi.stubEnv("TMPDIR", root);
      const settings = NodePath.join(root, "settings.json");
      const artifactPath = NodePath.join(root, "T3.CodeShip.dmg");

      await loadDmgBuilder().customizeDmg({
        appPath: NodePath.join(root, "T3.CodeShip.app"),
        artifactPath,
        volumeName: "T3.CodeShip",
        specification: { contents: [] },
        packager: {
          packagerOptions: {},
          info: { getWorkspaceRoot: async () => root },
          getResource: async () => null,
          getTempFile: async () => settings,
        },
      });

      expect((await NodeFSP.readFile(received, "utf8")).trimEnd().split("\n")).toEqual([
        "-s",
        settings,
        "--detach-retries",
        "11",
        "T3.CodeShip",
        artifactPath,
      ]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
