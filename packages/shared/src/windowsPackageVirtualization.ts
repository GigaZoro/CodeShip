// @effect-diagnostics nodeBuiltinImport:off -- Desktop and server startup run this before their runtimes; Effect's stat loses 64-bit NTFS file indexes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * A process started by a packaged (MSIX) app, such as Claude Desktop, can inherit the package's
 * AppData redirection without its identity: the user's AppData folders then resolve to the
 * package's `LocalCache`, so everything it starts reads and writes that app's copy of AppData.
 */
export interface WindowsPackageVirtualization {
  /** The package's folder under `AppData\Local\Packages`, such as `Claude_pzs8sxrjxfjjc`. */
  readonly packageFamilyName: string;
  /** The user's AppData folder, which opens into the package's `LocalCache`. */
  readonly folder: string;
}

export interface WindowsPackageVirtualizationProbe {
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  /** The folder's volume and file index, or undefined when it cannot be read. */
  readonly identity: (folder: string) => string | undefined;
  readonly list: (folder: string) => ReadonlyArray<string>;
}

/** The package whose `LocalCache` the user's AppData opens into, if any. */
export function findWindowsPackageVirtualization(
  probe: WindowsPackageVirtualizationProbe,
): WindowsPackageVirtualization | undefined {
  const { join } = NodePath.win32;
  const appData = join(probe.homeDirectory, "AppData");
  const identity = probe.identity(appData);
  if (identity === undefined) return undefined;
  // The redirection leaves package folders alone, so each real `LocalCache` stays reachable.
  const packages = join(probe.environment.LOCALAPPDATA || join(appData, "Local"), "Packages");
  for (const packageFamilyName of probe.list(packages)) {
    if (probe.identity(join(packages, packageFamilyName, "LocalCache")) === identity) {
      return { packageFamilyName, folder: appData };
    }
  }
  return undefined;
}

const fileIdentity = (folder: string): string | undefined => {
  try {
    const stats = NodeFS.statSync(folder, { bigint: true, throwIfNoEntry: false });
    // Some file systems report no file index; equal zeros would match every folder.
    return stats === undefined || stats.ino === 0n ? undefined : `${stats.dev}:${stats.ino}`;
  } catch {
    // A folder this user cannot open cannot be the one their AppData opens into.
    return undefined;
  }
};

const listFolder = (folder: string): ReadonlyArray<string> => {
  try {
    return NodeFS.readdirSync(folder);
  } catch {
    return [];
  }
};

/** Call on Windows only, before anything is written under AppData. */
export const detectWindowsPackageVirtualization = (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}): WindowsPackageVirtualization | undefined =>
  findWindowsPackageVirtualization({ ...input, identity: fileIdentity, list: listFolder });
