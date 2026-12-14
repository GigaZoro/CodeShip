// @effect-diagnostics nodeBuiltinImport:off -- The Windows test builds a real redirected folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { isWindowsHost } from "./testing/hostPlatform.ts";
import {
  detectWindowsPackageVirtualization,
  findWindowsPackageVirtualization,
} from "./windowsPackageVirtualization.ts";

const HOME = "C:\\Users\\Admin";
const PACKAGES = `${HOME}\\AppData\\Local\\Packages`;
const CLAUDE = "Claude_pzs8sxrjxfjjc";

// Index values as Zoro-PC reported them: AppData, then Claude's LocalCache, which it opens into.
const OWN = "3994145972:38843546786298339";
const CLAUDE_CACHE = "3994145972:8444249302299654";
const caches = (packages: string) => ({
  [`${packages}\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalCache`]: "3994145972:200",
  [`${packages}\\${CLAUDE}\\LocalCache`]: CLAUDE_CACHE,
});

const probe = (
  identities: Record<string, string>,
  environment: NodeJS.ProcessEnv = {},
  packages = PACKAGES,
) => ({
  environment,
  homeDirectory: HOME,
  identity: (folder: string) => identities[folder],
  list: (folder: string) =>
    folder === packages ? ["Microsoft.WindowsTerminal_8wekyb3d8bbwe", "NoCache_1", CLAUDE] : [],
});

describe("findWindowsPackageVirtualization", () => {
  it("finds nothing when AppData is the user's own", () => {
    const identities = { [`${HOME}\\AppData`]: OWN, ...caches(PACKAGES) };

    expect(findWindowsPackageVirtualization(probe(identities))).toBeUndefined();
  });

  it.each([
    { name: "unset", environment: {} },
    { name: "empty", environment: { LOCALAPPDATA: "" } },
  ])(
    "names the package whose LocalCache AppData opens into, LOCALAPPDATA $name",
    ({ environment }) => {
      const identities = { [`${HOME}\\AppData`]: CLAUDE_CACHE, ...caches(PACKAGES) };

      expect(findWindowsPackageVirtualization(probe(identities, environment))).toEqual({
        packageFamilyName: CLAUDE,
        folder: `${HOME}\\AppData`,
      });
    },
  );

  it("looks for packages under a relocated LOCALAPPDATA", () => {
    const packages = "D:\\Profiles\\Admin\\Local\\Packages";
    const identities = { [`${HOME}\\AppData`]: CLAUDE_CACHE, ...caches(packages) };

    expect(
      findWindowsPackageVirtualization(
        probe(identities, { LOCALAPPDATA: "D:\\Profiles\\Admin\\Local" }, packages),
      ),
    ).toEqual({ packageFamilyName: CLAUDE, folder: `${HOME}\\AppData` });
  });

  it("finds nothing when AppData cannot be read", () => {
    expect(findWindowsPackageVirtualization(probe(caches(PACKAGES)))).toBeUndefined();
  });
});

// A junction stands in for the redirection: both make the user's AppData open a package's LocalCache.
describe.runIf(isWindowsHost)("detectWindowsPackageVirtualization", () => {
  it("names the package whose LocalCache a redirected AppData opens into", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-package-redirect-"));
    try {
      const home = NodePath.join(root, "home");
      const environment = { LOCALAPPDATA: NodePath.join(root, "Local") };
      const localCache = NodePath.join(
        environment.LOCALAPPDATA,
        "Packages",
        "Claude_test",
        "LocalCache",
      );
      const appData = NodePath.join(home, "AppData");
      NodeFS.mkdirSync(localCache, { recursive: true });
      NodeFS.mkdirSync(appData, { recursive: true });
      const own = detectWindowsPackageVirtualization({ environment, homeDirectory: home });
      NodeFS.rmdirSync(appData);
      NodeFS.symlinkSync(localCache, appData, "junction");

      const redirected = detectWindowsPackageVirtualization({ environment, homeDirectory: home });

      expect({ own, redirected }).toEqual({
        own: undefined,
        redirected: { packageFamilyName: "Claude_test", folder: appData },
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
