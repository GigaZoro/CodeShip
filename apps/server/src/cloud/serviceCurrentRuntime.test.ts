import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Injects step-level faults into the standalone Windows FS publication seam.
import * as NodeFSP from "node:fs/promises";

import {
  clearUnitReloadPending,
  failedLauncherPath,
  findWorkingFallbackLauncherVersion,
  pinnedRuntimeExists,
  pointServiceCurrentRuntime,
  readCurrentUpdatePending,
  readServiceCurrentLinkVersion,
  readServiceCurrentVersion,
  readUnitReloadPending,
  reconcileInstalledServiceUnit,
  recordFailedLauncher,
  recordUnitReloadPending,
  serviceCurrentDir,
  serviceCurrentEntryPath,
  serviceCurrentTargetVersion,
  unitReloadPendingPath,
} from "./serviceCurrentRuntime.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  migrateServiceUnitToCurrent,
  serviceUnitBaseDirOf,
  serviceUnitEnvironmentIsUncertain,
  serviceUnitEnvironmentPathEntriesOf,
  serviceUnitInvocationsOf,
  serviceUnitInvocationTokensOf,
  serviceUnitProgramOf,
} from "./serviceProtocol.ts";

it.layer(NodeServices.layer)("serviceCurrentRuntime", (it) => {
  it.effect("creates, switches, and reads the stable runtime/current entry idempotently", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-current-" });
      const entryName = isWindowsHost ? "t3.exe" : "t3";
      for (const version of ["1.0.0", "1.1.0"]) {
        const versionDir = path.join(baseDir, "runtime", "versions", version);
        yield* fs.makeDirectory(versionDir, { recursive: true });
        yield* fs.writeFileString(path.join(versionDir, entryName), version);
      }

      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBeUndefined();
      expect(yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.0.0"))).toEqual({
        changed: true,
        locked: false,
      });
      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.0.0");
      expect(yield* fs.readFileString(path.join(serviceCurrentDir(baseDir, path), entryName))).toBe(
        "1.0.0",
      );

      // Re-pointing to the same version is a no-op.
      expect(yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.0.0"))).toEqual({
        changed: false,
        locked: false,
      });

      // Switching atomically updates what runtime/current resolves to.
      expect(yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.1.0"))).toEqual({
        changed: true,
        locked: false,
      });
      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.1.0");
      expect(yield* fs.readFileString(path.join(serviceCurrentDir(baseDir, path), entryName))).toBe(
        "1.1.0",
      );

      // Reads the version through a symlinked T3 home as well.
      const aliasDir = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-current-alias-" }),
        "home",
      );
      yield* linkDirectory(baseDir, aliasDir);
      expect(yield* Effect.promise(() => readServiceCurrentVersion(aliasDir))).toBe("1.1.0");

      // Still reports the target version even if its version folder was removed.
      yield* fs.remove(path.join(baseDir, "runtime", "versions", "1.1.0"), { recursive: true });
      expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.1.0");
      if (isWindowsHost) {
        // On Windows the hardlinked/copied executable remains startable even after versions/1.1.0 is gone.
        expect(
          yield* fs.readFileString(path.join(serviceCurrentDir(baseDir, path), entryName)),
        ).toBe("1.1.0");
      }
    }),
  );

  it.effect("refuses invalid versions and unexpected paths at runtime/current", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-current-err-" });

      yield* Effect.promise(() =>
        expect(pointServiceCurrentRuntime(baseDir, "../escape")).rejects.toThrow(
          "not an exact t3 version",
        ),
      );

      const currentDir = serviceCurrentDir(baseDir, path);
      if (isWindowsHost) {
        yield* fs.makeDirectory(path.dirname(currentDir), { recursive: true });
        yield* fs.writeFileString(currentDir, "data");
        yield* Effect.promise(() =>
          expect(pointServiceCurrentRuntime(baseDir, "1.0.0")).rejects.toThrow(
            "Refusing to replace unexpected path",
          ),
        );
        expect(yield* fs.readFileString(currentDir)).toBe("data");
      } else {
        yield* fs.makeDirectory(currentDir, { recursive: true });
        yield* fs.writeFileString(path.join(currentDir, "keep"), "data");
        yield* Effect.promise(() =>
          expect(pointServiceCurrentRuntime(baseDir, "1.0.0")).rejects.toThrow(
            "Refusing to replace non-link path",
          ),
        );
        expect(yield* fs.readFileString(path.join(currentDir, "keep"))).toBe("data");
      }
    }),
  );

  it.effect(
    "keeps Windows runtime/current/t3.exe continuously present across interruption at every publication step and lock contention",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-win-atomic-current-" });
        for (const version of ["1.0.0", "1.1.0"]) {
          const versionDir = path.join(baseDir, "runtime", "versions", version);
          yield* fs.makeDirectory(versionDir, { recursive: true });
          yield* fs.writeFileString(path.join(versionDir, "t3.exe"), `exe-${version}`);
        }

        const currentExe = path.join(serviceCurrentDir(baseDir, path), "t3.exe");
        const operations: Array<string> = [];
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.0.0", {
              windowsFs: true,
              targetPlatform: "win32",
              windowsRenameRetryMs: 0,
            }),
          ),
        ).toEqual({ changed: true, locked: false });
        expect(yield* fs.readFileString(currentExe)).toBe("exe-1.0.0");
        expect(
          yield* Effect.promise(() => readServiceCurrentVersion(baseDir, { windowsFs: true })),
        ).toBe("1.0.0");
        expect(
          yield* Effect.promise(() => readServiceCurrentLinkVersion(baseDir, { windowsFs: true })),
        ).toBeUndefined();

        // Interrupting at link, copyFile fallback, rename, or .version write never leaves current/t3.exe missing.
        for (const failAt of ["link-fatal", "copyFile", "rename", "replaceFile"] as const) {
          const expectedAfterFailure = failAt === "replaceFile" ? "exe-1.1.0" : "exe-1.0.0";
          if (failAt === "replaceFile") {
            yield* Effect.promise(() =>
              pointServiceCurrentRuntime(baseDir, "1.0.0", {
                windowsFs: true,
                targetPlatform: "win32",
                windowsRenameRetryMs: 0,
              }),
            );
          }
          yield* Effect.promise(() =>
            expect(
              pointServiceCurrentRuntime(baseDir, "1.1.0", {
                windowsFs: true,
                targetPlatform: "win32",
                windowsRenameRetryMs: 0,
                fs: {
                  link: async (src, dst) => {
                    operations.push(`link:${failAt}`);
                    if (failAt === "link-fatal") {
                      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
                    }
                    if (failAt === "copyFile") {
                      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
                    }
                    await NodeFSP.link(src, dst);
                  },
                  copyFile: async (src, dst) => {
                    operations.push(`copyFile:${failAt}`);
                    if (failAt === "copyFile") throw new Error("interrupted copy");
                    await NodeFSP.copyFile(src, dst);
                  },
                  rename: async (src, dst) => {
                    operations.push(`rename:${failAt}`);
                    if (failAt === "rename") throw new Error("interrupted rename");
                    await NodeFSP.rename(src, dst);
                  },
                  replaceFile: async (target, content) => {
                    operations.push(`replaceFile:${failAt}`);
                    if (failAt === "replaceFile") throw new Error("interrupted version stamp");
                    await NodeFSP.writeFile(target, content);
                  },
                },
              }),
            ).rejects.toThrow(),
          );
          expect(yield* fs.exists(currentExe)).toBe(true);
          expect(yield* fs.readFileString(currentExe)).toBe(expectedAfterFailure);
        }

        // Reset back to 1.0.0, then verify copyFile fallback + locked EACCES handling.
        yield* Effect.promise(() =>
          pointServiceCurrentRuntime(baseDir, "1.0.0", {
            windowsFs: true,
            targetPlatform: "win32",
            windowsRenameRetryMs: 0,
          }),
        );
        const lockError = () => Object.assign(new Error("locked"), { code: "EACCES" });
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.1.0", {
              windowsFs: true,
              targetPlatform: "win32",
              allowLocked: true,
              windowsRenameRetryMs: 0,
              fs: {
                rename: async () => {
                  throw lockError();
                },
              },
            }),
          ),
        ).toEqual({ changed: false, locked: true });
        expect(yield* fs.readFileString(currentExe)).toBe("exe-1.0.0");
        expect(yield* Effect.promise(() => readCurrentUpdatePending(baseDir))).toEqual({
          pending: true,
          version: "1.1.0",
        });

        // Copy fallback succeeds when hardlinks are unsupported (EXDEV), clears pending marker, and survives removing versions/1.1.0.
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.1.0", {
              windowsFs: true,
              targetPlatform: "win32",
              windowsRenameRetryMs: 0,
              fs: {
                link: async () => {
                  throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
                },
              },
            }),
          ),
        ).toEqual({ changed: true, locked: false });
        expect(yield* Effect.promise(() => readCurrentUpdatePending(baseDir))).toEqual({
          pending: false,
        });

        // Reconciling the identical running copy (distinct inode) must NOT attempt rename or create false deferrals.
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.1.0", {
              windowsFs: true,
              targetPlatform: "win32",
              allowLocked: true,
              windowsRenameRetryMs: 0,
              fs: {
                rename: async () => {
                  throw lockError();
                },
              },
            }),
          ),
        ).toEqual({ changed: false, locked: false });
        expect(yield* Effect.promise(() => readCurrentUpdatePending(baseDir))).toEqual({
          pending: false,
        });

        // Interrupted .version write: executable already holds 1.1.0 bytes while .version still says 1.0.0.
        // Reconciliation must verify bytes independently, repair .version in-place without rename, and clear pending.
        yield* fs.writeFileString(path.join(baseDir, "runtime", "current", ".version"), "1.0.0\n");
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.1.0", {
              windowsFs: true,
              targetPlatform: "win32",
              allowLocked: true,
              windowsRenameRetryMs: 0,
              fs: {
                rename: async () => {
                  throw lockError();
                },
              },
            }),
          ),
        ).toEqual({ changed: true, locked: false });
        expect(
          yield* Effect.promise(() => readServiceCurrentVersion(baseDir, { windowsFs: true })),
        ).toBe("1.1.0");
        expect(yield* Effect.promise(() => readCurrentUpdatePending(baseDir))).toEqual({
          pending: false,
        });

        // A same-sized but different-content executable is NOT treated as identical even with matching .version.
        yield* fs.writeFileString(currentExe, "exe-1.0.0");
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.1.0", {
              windowsFs: true,
              targetPlatform: "win32",
              allowLocked: true,
              windowsRenameRetryMs: 0,
              fs: {
                rename: async () => {
                  throw lockError();
                },
              },
            }),
          ),
        ).toEqual({ changed: false, locked: true });
        expect(yield* Effect.promise(() => readCurrentUpdatePending(baseDir))).toEqual({
          pending: true,
          version: "1.1.0",
        });

        // Restore identical copy of 1.1.0, then verify copy survives removing versions/1.1.0.
        expect(
          yield* Effect.promise(() =>
            pointServiceCurrentRuntime(baseDir, "1.1.0", {
              windowsFs: true,
              targetPlatform: "win32",
              windowsRenameRetryMs: 0,
              fs: {
                link: async () => {
                  throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
                },
              },
            }),
          ),
        ).toEqual({ changed: true, locked: false });
        yield* fs.remove(path.join(baseDir, "runtime", "versions", "1.1.0"), { recursive: true });
        expect(yield* fs.readFileString(currentExe)).toBe("exe-1.1.0");
        expect(operations.length).toBeGreaterThan(0);
      }),
  );

  it.effect("merges and fail-closes .unit-reload-pending markers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reload-marker-" });

      expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
        pending: false,
        programs: [],
        suspendPrune: false,
        clearOnStableStart: false,
      });

      yield* Effect.promise(() =>
        recordUnitReloadPending(baseDir, ["/home/me/.t3/runtime/versions/1.0.0/t3"], {
          clearOnStableStart: true,
        }),
      );
      expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
        pending: true,
        programs: ["/home/me/.t3/runtime/versions/1.0.0/t3"],
        suspendPrune: false,
        clearOnStableStart: true,
      });
      yield* Effect.promise(() =>
        recordUnitReloadPending(baseDir, ["/home/me/.t3/runtime/versions/1.1.0/t3"]),
      );
      expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
        pending: true,
        programs: [
          "/home/me/.t3/runtime/versions/1.0.0/t3",
          "/home/me/.t3/runtime/versions/1.1.0/t3",
        ],
        suspendPrune: false,
        clearOnStableStart: false,
      });

      // Empty or unparseable marker fails closed with suspendPrune: true.
      yield* fs.writeFileString(unitReloadPendingPath(baseDir), "");
      expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
        pending: true,
        programs: [],
        suspendPrune: true,
        clearOnStableStart: false,
      });

      yield* Effect.promise(() => clearUnitReloadPending(baseDir));
      expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
        pending: false,
        programs: [],
        suspendPrune: false,
        clearOnStableStart: false,
      });
    }),
  );

  it("formats platform-specific entry paths under runtime/current", () => {
    expect(
      serviceCurrentEntryPath("/home/zoro/.t3", "linux", { join: (...p) => p.join("/") }),
    ).toBe("/home/zoro/.t3/runtime/current/t3");
    expect(
      serviceCurrentEntryPath("C:\\Users\\theo\\.t3", "win32", { join: (...p) => p.join("\\") }),
    ).toBe("C:\\Users\\theo\\.t3\\runtime\\current\\t3.exe");
  });

  it("extracts exact versions from Windows extended-length junction targets and rejects nested paths", () => {
    expect(
      serviceCurrentTargetVersion(
        "C:\\Users\\theo\\.t3\\runtime\\versions",
        "\\\\?\\C:\\Users\\theo\\.t3\\runtime\\versions\\2026.1220.5\\",
        true,
      ),
    ).toBe("2026.1220.5");
    expect(
      serviceCurrentTargetVersion(
        "C:\\Users\\theo\\.t3\\runtime\\versions",
        "c:\\users\\theo\\.t3\\runtime\\versions\\1.2.3-Nightly.1",
        true,
      ),
    ).toBe("1.2.3-Nightly.1");
    expect(
      serviceCurrentTargetVersion(
        "C:\\Users\\theo\\.t3\\runtime\\versions",
        "\\\\?\\C:\\Users\\theo\\.t3\\runtime\\versions\\1.2.3\\nested",
        true,
      ),
    ).toBeUndefined();
    expect(
      serviceCurrentTargetVersion(
        "\\\\server\\share\\.t3\\runtime\\versions",
        "\\\\?\\UNC\\server\\share\\.t3\\runtime\\versions\\1.2.3\\",
        true,
      ),
    ).toBe("1.2.3");
  });

  it("validates executable ownership, argv[0], and exact version before migrating legacy units", () => {
    const owned = { ownedBaseDirs: ["/home/me/.t3"] };

    // Foreign home must NOT be migrated even though it matches `runtime/versions/1.2.3/t3`.
    expect(
      migrateServiceUnitToCurrent(
        "[Service]\nEnvironment=T3CODE_HOME=/home/me/.t3\nExecStart=/srv/special/runtime/versions/1.2.3/t3 __service-launcher\n",
        owned,
      ),
    ).toBeUndefined();

    // Wrapper binary passing a versioned path as an argument must NOT be migrated.
    expect(
      migrateServiceUnitToCurrent(
        "[Service]\nEnvironment=T3CODE_HOME=/home/me/.t3\nExecStart=/usr/bin/env /home/me/.t3/runtime/versions/1.2.3/t3 __service-launcher\n",
        owned,
      ),
    ).toBeUndefined();

    // Non-exact version directory must NOT be migrated.
    expect(
      migrateServiceUnitToCurrent(
        "[Service]\nEnvironment=T3CODE_HOME=/home/me/.t3\nExecStart=/home/me/.t3/runtime/versions/custom-dev/t3 __service-launcher\n",
        owned,
      ),
    ).toBeUndefined();

    // Validated quoted systemd unit with spaces and % escapes migrates cleanly.
    const quoted = migrateServiceUnitToCurrent(
      '[Service]\nEnvironment=T3CODE_HOME="/home/me/T3 100%%"\nExecStart="/home/me/T3 100%%/runtime/versions/1.2.3/t3" __service-launcher\n',
      { ownedBaseDirs: ["/home/me/T3 100%"] },
    );
    expect(quoted).toEqual({
      contents:
        '[Service]\nEnvironment=T3CODE_HOME="/home/me/T3 100%%"\nExecStart="/home/me/T3 100%%/runtime/current/t3" __service-launcher\n',
      fromVersion: "1.2.3",
      previousProgram: "/home/me/T3 100%/runtime/versions/1.2.3/t3",
      previousReferences: ["/home/me/T3 100%/runtime/versions/1.2.3/t3"],
    });

    // Symlinked alias home matches via canonicalizeDir and keeps the unit's alias spelling.
    const aliased = migrateServiceUnitToCurrent(
      "[Service]\nEnvironment=T3CODE_HOME=/home/me/alias\nExecStart=/home/me/alias/runtime/versions/1.2.3/t3 __service-launcher\n",
      {
        ownedBaseDirs: ["/real/t3"],
        canonicalizeDir: (dir) => (dir === "/home/me/alias" ? "/real/t3" : dir),
      },
    );
    expect(aliased).toEqual({
      contents:
        "[Service]\nEnvironment=T3CODE_HOME=/home/me/alias\nExecStart=/home/me/alias/runtime/current/t3 __service-launcher\n",
      fromVersion: "1.2.3",
      previousProgram: "/home/me/alias/runtime/versions/1.2.3/t3",
      previousReferences: ["/home/me/alias/runtime/versions/1.2.3/t3"],
    });

    // Windows Task Scheduler XML with conhost.exe and & preserves entity escaping.
    const task = migrateServiceUnitToCurrent(
      '<Task><Actions><Exec><Command>C:\\Windows\\System32\\conhost.exe</Command><Arguments>--headless "C:\\Users\\theo\\T3 a&amp;b\\runtime\\versions\\1.2.3\\t3.exe" "__service-launcher" "--base-dir" "C:\\Users\\theo\\T3 a&amp;b"</Arguments></Exec></Actions></Task>',
      { ownedBaseDirs: ["C:\\Users\\theo\\T3 a&b"] },
    );
    expect(task).toEqual({
      contents:
        '<Task><Actions><Exec><Command>C:\\Windows\\System32\\conhost.exe</Command><Arguments>--headless "C:\\Users\\theo\\T3 a&amp;b\\runtime\\current\\t3.exe" "__service-launcher" "--base-dir" "C:\\Users\\theo\\T3 a&amp;b"</Arguments></Exec></Actions></Task>',
      fromVersion: "1.2.3",
      previousProgram: "C:\\Users\\theo\\T3 a&b\\runtime\\versions\\1.2.3\\t3.exe",
      previousReferences: ["C:\\Users\\theo\\T3 a&b\\runtime\\versions\\1.2.3\\t3.exe"],
    });

    // Custom Task Scheduler <Command> wrapper and custom-path `conhost.exe` must NOT be migrated.
    const customTask =
      '<Task><Actions><Exec><Command>C:\\custom\\wrapper.exe</Command><Arguments>--headless "C:\\Users\\theo\\.t3\\runtime\\versions\\1.2.3\\t3.exe" "__service-launcher" "--base-dir" "C:\\Users\\theo\\.t3"</Arguments></Exec></Actions></Task>';
    expect(
      migrateServiceUnitToCurrent(customTask, { ownedBaseDirs: ["C:\\Users\\theo\\.t3"] }),
    ).toBeUndefined();
    expect(serviceUnitProgramOf(customTask)).toBe("C:\\custom\\wrapper.exe");
    expect(serviceUnitInvocationTokensOf(customTask)).toContain(
      "C:\\Users\\theo\\.t3\\runtime\\versions\\1.2.3\\t3.exe",
    );

    const customConhostTask =
      '<Task><Actions><Exec><Command>C:\\tools\\conhost.exe</Command><Arguments>--headless "C:\\Users\\theo\\.t3\\runtime\\versions\\1.2.3\\t3.exe" "__service-launcher" "--base-dir" "C:\\Users\\theo\\.t3"</Arguments></Exec></Actions></Task>';
    expect(
      migrateServiceUnitToCurrent(customConhostTask, { ownedBaseDirs: ["C:\\Users\\theo\\.t3"] }),
    ).toBeUndefined();
    expect(serviceUnitProgramOf(customConhostTask)).toBe("C:\\tools\\conhost.exe");

    // Non-default Windows SystemRoot accepts its own System32\conhost.exe and rejects C:\Windows.
    const customRootTask =
      '<Task><Actions><Exec><Command>D:\\WinNT\\System32\\conhost.exe</Command><Arguments>--headless "C:\\Users\\theo\\.t3\\runtime\\versions\\1.2.3\\t3.exe" "__service-launcher" "--base-dir" "C:\\Users\\theo\\.t3"</Arguments></Exec></Actions></Task>';
    expect(
      migrateServiceUnitToCurrent(customRootTask, {
        ownedBaseDirs: ["C:\\Users\\theo\\.t3"],
        windowsSystemRoot: "C:\\Windows",
      }),
    ).toBeUndefined();
    expect(
      migrateServiceUnitToCurrent(customRootTask, {
        ownedBaseDirs: ["C:\\Users\\theo\\.t3"],
        windowsSystemRoot: "D:\\WinNT",
      })?.fromVersion,
    ).toBe("1.2.3");

    // Launchd plist with <key>Program</key> override must NOT be migrated; program & tokens reflect both.
    const customPlist = [
      "<plist><dict>",
      "<key>Program</key><string>/custom/wrapper</string>",
      "<key>ProgramArguments</key><array>",
      "<string>/home/me/.t3/runtime/versions/1.2.3/t3</string>",
      "<string>__service-launcher</string>",
      "</array>",
      "</dict></plist>",
    ].join("\n");
    expect(migrateServiceUnitToCurrent(customPlist, owned)).toBeUndefined();
    expect(serviceUnitProgramOf(customPlist)).toBe("/custom/wrapper");
    expect(serviceUnitInvocationTokensOf(customPlist)).toEqual([
      "/custom/wrapper",
      "/home/me/.t3/runtime/versions/1.2.3/t3",
      "__service-launcher",
    ]);

    // Multi-ExecStart systemd unit (including `ExecStart = ...` whitespace, continuations, and ExecStartPre) must NOT be migrated.
    const multiExecStart = [
      "[Service]",
      "Type=oneshot",
      "Environment = T3CODE_HOME=/home/me/.t3",
      "ExecStart=/home/me/.t3/runtime/versions/1.1.0/t3 __service-launcher",
      "ExecStart = /home/me/.t3/runtime/versions/1.0.0/t3 __service-launcher",
    ].join("\n");
    expect(migrateServiceUnitToCurrent(multiExecStart, owned)).toBeUndefined();
    expect(serviceUnitInvocationsOf(multiExecStart)).toEqual([
      ["/home/me/.t3/runtime/versions/1.1.0/t3", "__service-launcher"],
      ["/home/me/.t3/runtime/versions/1.0.0/t3", "__service-launcher"],
    ]);

    const continuedExecStart = [
      "[Service]",
      "Environment=T3CODE_HOME=/home/me/.t3",
      "ExecStart=/usr/bin/env \\",
      "# comment inside continuation",
      "  /home/me/.t3/runtime/versions/1.0.0/t3 \\",
      "  __service-launcher",
    ].join("\n");
    expect(migrateServiceUnitToCurrent(continuedExecStart, owned)).toBeUndefined();
    expect(serviceUnitInvocationsOf(continuedExecStart)).toEqual([
      ["/usr/bin/env", "/home/me/.t3/runtime/versions/1.0.0/t3", "__service-launcher"],
    ]);

    const withExecStartPre = [
      "[Service]",
      "Environment=T3CODE_HOME=/home/me/.t3",
      "ExecStartPre=/home/me/.t3/runtime/versions/1.0.0/t3 --version",
      "ExecStart=/home/me/.t3/runtime/versions/1.1.0/t3 __service-launcher",
    ].join("\n");
    expect(migrateServiceUnitToCurrent(withExecStartPre, owned)).toBeUndefined();
    expect(serviceUnitInvocationsOf(withExecStartPre)).toHaveLength(2);

    // Oneshot `;`-separated commands and multi-assignment `Environment=` lines parse as distinct commands/vars.
    const semicolonOneshot = [
      "[Service]",
      "Type=oneshot",
      "Environment=T3CODE_HOME=/home/me/.t3 OTHER=value",
      "ExecStart=/home/me/.t3/runtime/versions/1.0.0/t3 __service-launcher ; /opt/opaque-wrapper",
    ].join("\n");
    expect(migrateServiceUnitToCurrent(semicolonOneshot, owned)).toBeUndefined();
    expect(serviceUnitBaseDirOf(semicolonOneshot)).toBe("/home/me/.t3");
    expect(serviceUnitInvocationsOf(semicolonOneshot)).toEqual([
      ["/home/me/.t3/runtime/versions/1.0.0/t3", "__service-launcher"],
      ["/opt/opaque-wrapper"],
    ]);
    expect(
      serviceUnitBaseDirOf('[Service]\nEnvironment="T3CODE_HOME=/home/me/T3 100%%" OTHER=value\n'),
    ).toBe("/home/me/T3 100%");
    expect(
      serviceUnitBaseDirOf(
        "[Service]\nEnvironment=T3CODE_HOME=/home/example/T3\\x20Data OTHER=value\n",
      ),
    ).toBe("/home/example/T3 Data");
    expect(
      serviceUnitEnvironmentIsUncertain(
        "[Service]\nEnvironment=T3CODE_HOME=%h/.t3\n",
        "T3CODE_HOME",
      ),
    ).toBe(true);
    expect(
      serviceUnitEnvironmentIsUncertain(
        "[Service]\nEnvironmentFile=/etc/default/t3\nEnvironment=T3CODE_HOME=/home/me/.t3\n",
        "T3CODE_HOME",
      ),
    ).toBe(true);

    // Legacy launchd migration rewrites owned version directories on PATH while preserving unrelated XML entities.
    const legacyLaunchdWithPath = [
      "<plist><dict>",
      "<key>ProgramArguments</key><array>",
      "<string>/home/me/.t3/runtime/versions/1.0.0/t3</string>",
      "<string>__service-launcher</string>",
      "</array>",
      "<key>EnvironmentVariables</key><dict>",
      "<key>PATH</key><string>/opt/John&apos;s Tools/bin:/home/me/.t3/runtime/versions/1.0.0:/opt/&#x54;ools/bin</string>",
      "<key>T3CODE_HOME</key><string>/home/me/.t3</string>",
      "</dict>",
      "</dict></plist>",
    ].join("\n");
    const migratedLaunchd = migrateServiceUnitToCurrent(legacyLaunchdWithPath, owned);
    expect(migratedLaunchd).toEqual({
      contents: [
        "<plist><dict>",
        "<key>ProgramArguments</key><array>",
        "<string>/home/me/.t3/runtime/current/t3</string>",
        "<string>__service-launcher</string>",
        "</array>",
        "<key>EnvironmentVariables</key><dict>",
        "<key>PATH</key><string>/opt/John&apos;s Tools/bin:/home/me/.t3/runtime/current:/opt/&#x54;ools/bin</string>",
        "<key>T3CODE_HOME</key><string>/home/me/.t3</string>",
        "</dict>",
        "</dict></plist>",
      ].join("\n"),
      fromVersion: "1.0.0",
      previousProgram: "/home/me/.t3/runtime/versions/1.0.0/t3",
      previousReferences: [
        "/home/me/.t3/runtime/versions/1.0.0/t3",
        "/home/me/.t3/runtime/versions/1.0.0",
      ],
    });
    expect(serviceUnitEnvironmentPathEntriesOf(legacyLaunchdWithPath)).toEqual([
      "/opt/John's Tools/bin",
      "/home/me/.t3/runtime/versions/1.0.0",
      "/opt/Tools/bin",
    ]);
  });

  it.effect("pinnedRuntimeExists requires a regular executable file and matching sentinel", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-exists-" });
      const dirEntry = path.join(baseDir, "runtime", "versions", "1.0.0", "t3");
      yield* fs.makeDirectory(dirEntry, { recursive: true });
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "versions", "1.0.0", ".install-complete"),
        "1.0.0\n",
      );
      expect(yield* Effect.promise(() => pinnedRuntimeExists(baseDir, "1.0.0", "linux"))).toBe(
        false,
      );

      yield* fs.remove(dirEntry, { recursive: true });
      yield* fs.writeFileString(dirEntry, "binary");
      expect(yield* Effect.promise(() => pinnedRuntimeExists(baseDir, "1.0.0", "linux"))).toBe(
        true,
      );

      // Fallback resolution propagates non-ENOENT readdir errors instead of returning an empty list.
      yield* Effect.promise(() =>
        expect(
          findWorkingFallbackLauncherVersion(
            baseDir,
            { failedVersion: "1.1.0" },
            async () => true,
            {
              readdir: async () => {
                throw Object.assign(new Error("EIO"), { code: "EIO" });
              },
            },
          ),
        ).rejects.toThrow("EIO"),
      );
    }),
  );

  it.effect(
    "preserves failed-launcher fallback and repairs interrupted failed current during reconciliation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-failed-" });
        const entryName = isWindowsHost ? "t3.exe" : "t3";
        for (const version of ["1.0.0", "1.1.0"]) {
          const versionDir = path.join(baseDir, "runtime", "versions", version);
          yield* fs.makeDirectory(versionDir, { recursive: true });
          yield* fs.writeFileString(path.join(versionDir, entryName), version);
        }
        yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.0.0"));
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "u1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        yield* fs.writeFileString(failedLauncherPath(baseDir, path), "1.1.0\n");

        const logs: Array<string> = [];
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            lockStateFirst: true,
            runtimeExists: async () => true,
            log: (line) => {
              logs.push(line);
            },
          }),
        );
        expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.0.0");
        expect(logs.some((line) => line.includes("previously failed"))).toBe(true);

        // Interrupted failure recovery: runtime/current is still on failed 1.1.0 while .failed-launcher records fallback 1.0.0.
        yield* Effect.promise(() => pointServiceCurrentRuntime(baseDir, "1.1.0"));
        yield* Effect.promise(() =>
          recordFailedLauncher(baseDir, { failedVersion: "1.1.0", fallbackVersion: "1.0.0" }),
        );
        logs.length = 0;
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            lockStateFirst: true,
            runtimeExists: async () => true,
            log: (line) => {
              logs.push(line);
            },
          }),
        );
        expect(yield* Effect.promise(() => readServiceCurrentVersion(baseDir))).toBe("1.0.0");
        expect(logs.some((line) => line.includes("Repaired runtime/current"))).toBe(true);
      }),
  );

  it.effect.skipIf(isWindowsHost)(
    "retains launchd .unit-reload-pending until the manager starts from runtime/current",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-reconcile-launchd-" });
        for (const version of ["1.0.0", "1.1.0"]) {
          const versionDir = path.join(baseDir, "runtime", "versions", version);
          yield* fs.makeDirectory(versionDir, { recursive: true });
          yield* fs.writeFileString(path.join(versionDir, "t3"), version);
        }
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "u1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        const plistPath = path.join(baseDir, "com.t3tools.t3code.service.plist");
        const legacyProgram = path.join(baseDir, "runtime", "versions", "1.0.0", "t3");
        const stableProgram = serviceCurrentEntryPath(baseDir, "darwin", path);
        yield* fs.writeFileString(
          plistPath,
          [
            "<plist><dict>",
            `<key>ProgramArguments</key><array><string>${legacyProgram}</string><string>__service-launcher</string></array>`,
            `<key>EnvironmentVariables</key><dict><key>T3CODE_HOME</key><string>${baseDir}</string></dict>`,
            "</dict></plist>",
          ].join("\n"),
        );

        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            unit: { path: plistPath, reload: async () => false },
            lockStateFirst: true,
            targetPlatform: "darwin",
            runtimeExists: async () => true,
            log: () => undefined,
          }),
        );
        expect(yield* Effect.promise(() => readUnitReloadPending(baseDir))).toEqual({
          pending: true,
          programs: [legacyProgram],
          suspendPrune: false,
          clearOnStableStart: true,
        });

        // A start still launched from the legacy version keeps .unit-reload-pending intact.
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            unit: { path: plistPath, reload: async () => false },
            startedProgram: legacyProgram,
            lockStateFirst: true,
            targetPlatform: "darwin",
            runtimeExists: async () => true,
            log: () => undefined,
          }),
        );
        expect((yield* Effect.promise(() => readUnitReloadPending(baseDir))).pending).toBe(true);

        // Once launchd actually starts the outer launcher from runtime/current/t3, adoption clears the marker.
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            unit: { path: plistPath, reload: async () => false },
            startedProgram: stableProgram,
            lockStateFirst: true,
            targetPlatform: "darwin",
            runtimeExists: async () => true,
            log: () => undefined,
          }),
        );
        expect((yield* Effect.promise(() => readUnitReloadPending(baseDir))).pending).toBe(false);

        // A deferred rewrite of an already-stable unit (e.g. removing ExecStartPre referencing 1.0.0)
        // must NOT clear .unit-reload-pending merely from stable argv0 without an actual manager reload.
        const helperProgram = path.join(baseDir, "runtime", "versions", "1.0.0", "helper");
        yield* Effect.promise(() =>
          recordUnitReloadPending(baseDir, [stableProgram, helperProgram], {
            clearOnStableStart: false,
          }),
        );
        let reloadAttempts = 0;
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            unit: {
              path: plistPath,
              reload: async () => {
                reloadAttempts += 1;
                return false;
              },
            },
            startedProgram: stableProgram,
            lockStateFirst: true,
            targetPlatform: "darwin",
            runtimeExists: async () => true,
            log: () => undefined,
          }),
        );
        expect(reloadAttempts).toBe(1);
        expect((yield* Effect.promise(() => readUnitReloadPending(baseDir))).pending).toBe(true);

        // A real manager reload succeeds and clears the pending marker.
        yield* Effect.promise(() =>
          reconcileInstalledServiceUnit({
            baseDir,
            version: "1.1.0",
            unit: {
              path: plistPath,
              reload: async () => {
                reloadAttempts += 1;
                return true;
              },
            },
            startedProgram: stableProgram,
            lockStateFirst: true,
            targetPlatform: "darwin",
            runtimeExists: async () => true,
            log: () => undefined,
          }),
        );
        expect(reloadAttempts).toBe(2);
        expect((yield* Effect.promise(() => readUnitReloadPending(baseDir))).pending).toBe(false);
      }),
  );
});
