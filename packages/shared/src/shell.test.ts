// @effect-diagnostics nodeBuiltinImport:off -- The synchronous shell probe runs real commands with isolated config files.
import { DesktopHostTelemetryMessage } from "@t3tools/contracts/resourceTelemetry";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyShellEnvironment,
  catchSpawnLoopDefect,
  explicitCommandPathExists,
  findBrokenCommandSymlink,
  hasErrnoCode,
  isHostExhaustedError,
  pathSetup,
  pathSetupCommand,
  CommandAvailability,
  CommandResolutionCache,
  makePathDirectoryListings,
  PathDirectoryListings,
  type CommandAvailabilityChecker,
  invalidateCommandResolutions,
  gitForWindowsBash,
  isCommandAvailable,
  isCommandPath,
  listLoginShellCandidates,
  makeResolvedCommand,
  mergePathEntries,
  mergePathValues,
  npmShimExecutable,
  overrideEnvironment,
  preferGitForWindowsBinary,
  readEnvironmentFromLoginShell,
  readEnvironmentFromWindowsShell,
  requireSpawnDirectory,
  resolveCommandPath,
  resolveMatchingLauncher,
  resolveSpawnCommand,
  resolveWindowsEnvironment,
  runsGitWithoutConsole,
  windowsEnvironmentValueCommand,
  SpawnExecutableResolution,
  WindowsShellEnvironment,
  type WindowsShellEnvironmentReader,
  XcodeGitLocation,
} from "./shell.ts";

const decodeDesktopHostMessage = Schema.decodeUnknownSync(DesktopHostTelemetryMessage);
const WALL_CLOCK_EPOCH_MS = Date.parse("2026-12-01T12:00:00Z");
// NTP, a manual change or a resume from sleep can step the wall clock this far.
const WALL_CLOCK_STEP_MS = 60 * 60 * 1000;

const nativeProbe = vi.hoisted(() => ({
  execFile: vi.fn<typeof import("node:child_process").execFile>(),
  original: undefined as unknown as typeof import("node:child_process").execFile,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  nativeProbe.original = original.execFile;
  return { ...original, execFile: nativeProbe.execFile.mockImplementation(original.execFile) };
});

const withWindowsEnvironmentMocks = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  readEnvironment: (
    ...args: Parameters<WindowsShellEnvironmentReader>
  ) => Partial<Record<string, string>>,
  commandAvailable: CommandAvailabilityChecker,
) =>
  effect.pipe(
    Effect.provideService(WindowsShellEnvironment, (...args) =>
      Effect.sync(() => readEnvironment(...args)),
    ),
    Effect.provideService(CommandAvailability, commandAvailable),
  );

describe("readEnvironmentFromLoginShell", () => {
  // Opt in with an explicit binary, like the provider live probes; CI need not install Nu.
  it.runIf(process.env.T3_TEST_NU_PATH !== undefined)(
    "captures Nushell PATH and multiline values without external tools",
    () => {
      const shell = process.env.T3_TEST_NU_PATH!;
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-nu-env-"));
      try {
        const toolPath = NodePath.join(home, "nu tools", "bin");
        const extraToolPath = NodePath.join(home, "extra-tools", "bin");
        NodeFS.mkdirSync(toolPath, { recursive: true });
        NodeFS.mkdirSync(extraToolPath, { recursive: true });
        const config = NodePath.join(home, "config.nu");
        const envConfig = NodePath.join(home, "env.nu");
        NodeFS.writeFileSync(envConfig, "");
        NodeFS.writeFileSync(
          config,
          [
            `$env.PATH = [${JSON.stringify(toolPath)}, "~/extra-tools/bin", "rel/dir", ""]`,
            '$env.CUSTOM_VAR = "  first\\nsecond  "',
            '$env.EMPTY_VAR = ""',
            'print "startup noise"',
          ].join("\n"),
        );

        expect(
          readEnvironmentFromLoginShell(
            shell,
            ["MISSING_VAR", "PATH", "EMPTY_VAR", "CUSTOM_VAR"],
            (file, args, options) =>
              NodeChildProcess.execFileSync(
                file,
                ["--no-history", "--config", config, "--env-config", envConfig, ...args],
                {
                  ...options,
                  env: { HOME: home, XDG_CONFIG_HOME: home, PATH: toolPath },
                },
              ),
          ),
        ).toEqual({
          PATH: `${toolPath}:${extraToolPath}:rel/dir:`,
          CUSTOM_VAR: "  first\nsecond  ",
        });
      } finally {
        NodeFS.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it.runIf(NodeFS.existsSync("/bin/bash"))(
    "captures values when the profile replaces PATH and a DEBUG trap echoes commands",
    () => {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bash-env-"));
      try {
        const tools = NodePath.join(home, "tools 'quoted $dir");
        NodeFS.mkdirSync(tools);
        const printenv = NodeChildProcess.execFileSync("/bin/bash", ["-c", "type -P printenv"], {
          encoding: "utf8",
          env: { PATH: process.env.PATH },
        }).trim();
        // Symlink rather than copy so Apple Silicon AMFI keeps /usr/bin/printenv runnable.
        NodeFS.symlinkSync(printenv, NodePath.join(tools, "printenv"));
        vi.stubEnv("PATH", tools);
        const shellPath = NodePath.join(home, "bin");
        const bashEnv = NodePath.join(home, "env.bash");
        NodeFS.writeFileSync(
          bashEnv,
          [
            `export PATH='${shellPath.replaceAll("'", "'\\''")}'`,
            // Simulate a non-FHS host while retaining the real executable in its private prefix.
            "function /usr/bin/printenv { return 127; }",
            `trap 'echo -ne "\\033]0;\${BASH_COMMAND}\\007"' DEBUG`,
          ].join("\n"),
        );

        expect(
          readEnvironmentFromLoginShell(
            "/bin/bash",
            ["XDG_DATA_HOME", "PATH"],
            // Non-interactive bash reads only BASH_ENV, not the host's /etc startup files that -il runs.
            (file, [, command = ""], options) =>
              NodeChildProcess.execFileSync(file, ["-c", command], {
                ...options,
                env: { HOME: home, PATH: tools, TERM: "dumb", BASH_ENV: bashEnv },
              }),
          ),
        ).toEqual({ PATH: shellPath });
      } finally {
        vi.unstubAllEnvs();
        NodeFS.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("extracts multiple environment variables from a login shell command", () => {
    const execFile = vi.fn<
      (
        file: string,
        args: ReadonlyArray<string>,
        options: { encoding: "utf8"; timeout: number },
      ) => string
    >(() =>
      [
        "__T3CODE_ENV_PATH_START__",
        "/a:/b",
        "__T3CODE_ENV_PATH_END__",
        "__T3CODE_ENV_SSH_AUTH_SOCK_START__",
        "/tmp/secretive.sock",
        "__T3CODE_ENV_SSH_AUTH_SOCK_END__",
      ].join("\n"),
    );

    expect(readEnvironmentFromLoginShell("/bin/zsh", ["PATH", "SSH_AUTH_SOCK"], execFile)).toEqual({
      PATH: "/a:/b",
      SSH_AUTH_SOCK: "/tmp/secretive.sock",
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenCalledWith("/bin/zsh", expect.any(Array), {
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  });

  it("omits environment variables that are missing or empty", () => {
    const execFile = vi.fn<
      (
        file: string,
        args: ReadonlyArray<string>,
        options: { encoding: "utf8"; timeout: number },
      ) => string
    >(() =>
      [
        "__T3CODE_ENV_PATH_START__",
        "/a:/b",
        "__T3CODE_ENV_PATH_END__",
        "__T3CODE_ENV_SSH_AUTH_SOCK_START__",
        "__T3CODE_ENV_SSH_AUTH_SOCK_END__",
      ].join("\n"),
    );

    expect(readEnvironmentFromLoginShell("/bin/zsh", ["PATH", "SSH_AUTH_SOCK"], execFile)).toEqual({
      PATH: "/a:/b",
    });
  });

  it("preserves multiline values and surrounding whitespace", () => {
    const execFile = vi.fn<
      (
        file: string,
        args: ReadonlyArray<string>,
        options: { encoding: "utf8"; timeout: number },
      ) => string
    >(() =>
      [
        "__T3CODE_ENV_CUSTOM_VAR_START__",
        "  first\nsecond  ",
        "__T3CODE_ENV_CUSTOM_VAR_END__",
      ].join("\n"),
    );

    expect(readEnvironmentFromLoginShell("/bin/zsh", ["CUSTOM_VAR"], execFile)).toEqual({
      CUSTOM_VAR: "  first\nsecond  ",
    });
  });
});

describe("listLoginShellCandidates", () => {
  it("returns env shell, user shell, then the platform fallback without duplicates", () => {
    expect(listLoginShellCandidates("darwin", " /opt/homebrew/bin/nu ", "/bin/zsh")).toEqual([
      "/opt/homebrew/bin/nu",
      "/bin/zsh",
    ]);
  });
});

describe("isHostExhaustedError", () => {
  const failure = (code: string) => Object.assign(new Error(`spawn git ${code}`), { code });

  it("finds a refused process, file or memory request anywhere in the cause chain", () => {
    for (const code of ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]) {
      expect(isHostExhaustedError(failure(code))).toBe(true);
      expect(isHostExhaustedError(new Error("outer", { cause: { cause: failure(code) } }))).toBe(
        true,
      );
    }
  });

  it("ends on other failures, including a cause that points back at itself", () => {
    const looped: { cause?: unknown } = failure("ENOENT");
    looped.cause = { cause: looped };
    for (const error of [looped, failure("EACCES"), "EAGAIN", undefined])
      expect(isHostExhaustedError(error)).toBe(false);
  });
});

describe("overrideEnvironment", () => {
  it.each([
    [
      "darwin",
      [
        ["Case_Test", "base"],
        ["KEPT", "kept"],
        ["Straße", "host"],
        ["case_test", "project"],
        ["CASE_TEST", "local"],
        ["STRASSE", "configured"],
        ["ä", "first"],
        ["Ä", "last"],
      ],
    ],
    // Windows reads ß and SS as different letters; of ä and Ä, the launcher keeps the one set last.
    [
      "win32",
      [
        ["KEPT", "kept"],
        ["Straße", "host"],
        ["CASE_TEST", "local"],
        ["STRASSE", "configured"],
        ["ä", "first"],
        ["Ä", "last"],
      ],
    ],
  ] as const)("sets each later spelling over the earlier ones on %s", (platform, expected) => {
    expect(
      Object.entries(
        overrideEnvironment(
          { Case_Test: "base", KEPT: "kept", UNSET: undefined, Straße: "host", Ä: "host" },
          {
            case_test: "project",
            CASE_TEST: "local",
            STRASSE: "configured",
            ä: "first",
            Ä: "last",
          },
          platform,
        ),
      ),
    ).toStrictEqual(expected);
  });
});

describe("mergePathEntries", () => {
  it("prefers login-shell PATH entries and keeps inherited extras", () => {
    expect(
      mergePathEntries("/opt/homebrew/bin:/usr/bin", "/Users/test/.local/bin:/usr/bin", "darwin"),
    ).toBe("/opt/homebrew/bin:/usr/bin:/Users/test/.local/bin");
    expect(mergePathEntries("/opt/bin :/opt/bin", "/opt/bin :/usr/bin", "linux")).toBe(
      "/opt/bin :/opt/bin:/usr/bin",
    );
  });
});

describe("windowsEnvironmentValueCommand", () => {
  it("joins PATH as Process, then Machine, then User so prepends win and User installs still appear", () => {
    const command = windowsEnvironmentValueCommand("PATH");
    const processAt = command.indexOf("[Environment]::GetEnvironmentVariable('PATH','Process')");
    const machineAt = command.indexOf("[Environment]::GetEnvironmentVariable('PATH','Machine')");
    const userAt = command.indexOf("[Environment]::GetEnvironmentVariable('PATH','User')");
    expect(processAt).toBeGreaterThan(-1);
    expect(processAt).toBeLessThan(machineAt);
    expect(machineAt).toBeLessThan(userAt);
  });
});

describe("readEnvironmentFromWindowsShell", () => {
  effectIt.effect("yields while the native shell probe is pending", () =>
    Effect.gen(function* () {
      let completed = false;
      const [environment, completedBeforeProbeReturned] = yield* Effect.all(
        [
          readEnvironmentFromWindowsShell(["PATH"]).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                completed = true;
              }),
            ),
          ),
          Effect.sync(() => completed),
        ],
        { concurrency: 2 },
      );
      expect(completedBeforeProbeReturned).toBe(false);
      expect(environment).toBeTypeOf("object");
    }),
  );

  effectIt.layer(NodeServices.layer)("synchronous spawn failures", (it) => {
    it.effect("tries both shells and preserves baseline PATH repair", () =>
      Effect.gen(function* () {
        const execFile = nativeProbe.execFile;
        execFile.mockImplementationOnce(() => {
          throw new Error("spawn EPERM");
        });
        execFile.mockImplementationOnce(() => {
          throw new Error("spawn EINVAL");
        });
        try {
          const patch = yield* resolveWindowsEnvironment({
            PATH: "C:\\Windows",
            APPDATA: "C:\\Roaming",
          }).pipe(Effect.provideService(CommandAvailability, () => Effect.succeed(true)));
          expect(patch).toEqual({ PATH: "C:\\Windows;C:\\Roaming\\npm" });
          expect(execFile.mock.calls.slice(-2).map(([file]) => file)).toEqual([
            "pwsh.exe",
            "powershell.exe",
          ]);
        } finally {
          execFile.mockClear();
        }
      }),
    );
  });

  effectIt.effect("returns an empty environment after both shell candidates fail", () =>
    Effect.gen(function* () {
      const execFile = vi.fn(() => Effect.succeed(Option.none<string>()));
      expect(yield* readEnvironmentFromWindowsShell(["PATH"], {}, execFile)).toEqual({});
      expect(execFile).toHaveBeenCalledTimes(2);
    }),
  );

  effectIt.effect("does not launch a shell when no variables are requested", () =>
    Effect.gen(function* () {
      const execFile = vi.fn(() => Effect.succeed(Option.none<string>()));
      expect(yield* readEnvironmentFromWindowsShell([], {}, execFile)).toEqual({});
      expect(execFile).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect(
    "kills the native probe child on interruption without trying the next shell",
    () =>
      Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        const kill = vi.fn(() => true);
        const child = { kill, unref: vi.fn() } as unknown as ReturnType<
          typeof import("node:child_process").execFile
        >;
        const execFile = nativeProbe.execFile;
        execFile.mockClear();
        execFile.mockImplementationOnce(() => {
          started.resolve();
          return child;
        });
        try {
          const fiber = yield* readEnvironmentFromWindowsShell(["PATH"]).pipe(Effect.forkChild);
          yield* Effect.promise(() => started.promise);
          yield* Fiber.interrupt(fiber);
          expect(kill).toHaveBeenCalledTimes(1);
          expect(execFile).toHaveBeenCalledTimes(1);
          expect(execFile.mock.calls[0]?.[0]).toBe("pwsh.exe");
        } finally {
          execFile.mockClear();
        }
      }),
  );

  effectIt.effect("gives up on a shell that survives the kill and holds stdout open", () =>
    Effect.gen(function* () {
      const stdout = { destroy: vi.fn() };
      const unref = vi.fn();
      const child = { kill: vi.fn(() => true), stdout, unref } as unknown as ReturnType<
        typeof import("node:child_process").execFile
      >;
      const execFile = nativeProbe.execFile;
      execFile.mockClear();
      execFile.mockImplementation(() => child);
      try {
        const fiber = yield* readEnvironmentFromWindowsShell(["PATH"]).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("6 seconds");
        expect(execFile.mock.calls.map(([file]) => file)).toEqual(["pwsh.exe", "powershell.exe"]);
        yield* TestClock.adjust("6 seconds");
        expect(yield* Fiber.join(fiber)).toEqual({});
        expect(stdout.destroy).toHaveBeenCalledTimes(2);
        expect(unref).toHaveBeenCalledTimes(2);
      } finally {
        execFile.mockReset();
        execFile.mockImplementation(nativeProbe.original);
      }
    }),
  );

  effectIt.effect("extracts environment variables from a PowerShell command", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(
        () =>
          "__T3CODE_ENV_PATH_START__\nC:\\Users\\testuser\\AppData\\Roaming\\npm\n__T3CODE_ENV_PATH_END__\n",
      );

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Users\\testuser\\AppData\\Roaming\\npm",
      });
      expect(execFile).toHaveBeenCalledWith(
        "pwsh.exe",
        expect.arrayContaining(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]),
        { encoding: "utf8", timeout: 5000 },
      );
      expect(execFile.mock.calls[0]?.[1].at(-1)).toContain(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      );
    }),
  );

  effectIt.effect("strips CRLF delimiters from captured PowerShell values", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(
        () =>
          "__T3CODE_ENV_FNM_DIR_START__\r\nC:\\Users\\testuser\\AppData\\Roaming\\fnm\r\n__T3CODE_ENV_FNM_DIR_END__\r\n",
      );

      expect(
        yield* readEnvironmentFromWindowsShell(["FNM_DIR"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
      });
    }),
  );

  effectIt.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads a non-ASCII value from the real shell",
    () =>
      Effect.gen(function* () {
        const name = "T3CODE_TEST_NON_ASCII_PATH";
        const value = "C:\\Users\\Jürgen\\Grüße";
        vi.stubEnv(name, value);
        try {
          expect(yield* readEnvironmentFromWindowsShell([name])).toEqual({ [name]: value });
        } finally {
          vi.unstubAllEnvs();
        }
      }),
  );

  effectIt.effect("omits -NoProfile when loadProfile is enabled", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(() => "__T3CODE_ENV_PATH_START__\nC:\\Tools\n__T3CODE_ENV_PATH_END__\n");

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], { loadProfile: true }, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Tools",
      });
      expect(execFile).toHaveBeenCalledWith(
        "pwsh.exe",
        expect.arrayContaining(["-NoLogo", "-NonInteractive", "-Command"]),
        { encoding: "utf8", timeout: 5000 },
      );
      expect(execFile.mock.calls[0]?.[1]).not.toContain("-NoProfile");
    }),
  );

  effectIt.effect("falls back to Windows PowerShell when pwsh.exe is unavailable", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >((file) => {
        if (file === "pwsh.exe") {
          throw new Error("spawn pwsh.exe ENOENT");
        }
        return "__T3CODE_ENV_PATH_START__\nC:\\Tools\n__T3CODE_ENV_PATH_END__\n";
      });

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Tools",
      });
      expect(execFile).toHaveBeenNthCalledWith(1, "pwsh.exe", expect.any(Array), {
        encoding: "utf8",
        timeout: 5000,
      });
      expect(execFile).toHaveBeenNthCalledWith(2, "powershell.exe", expect.any(Array), {
        encoding: "utf8",
        timeout: 5000,
      });
    }),
  );
});

describe("mergePathValues", () => {
  it("sanitizes and dedupes Windows entries while preserving preferred order", () => {
    expect(
      mergePathValues(
        'C:\\Users\\testuser\\AppData\\Roaming\\npm;"C:\\Program Files\\nodejs"',
        "c:\\users\\testuser\\appdata\\roaming\\npm;C:\\Windows\\System32",
        "win32",
      ),
    ).toBe(
      "C:\\Users\\testuser\\AppData\\Roaming\\npm;C:\\Program Files\\nodejs;C:\\Windows\\System32",
    );
  });

  it("removes stray quotes from Windows entries", () => {
    expect(
      mergePathValues(
        'C:\\Windows\\System32;C:\\cloudflared.exe;C:";C:\\Program Files\\nodejs',
        undefined,
        "win32",
      ),
    ).toBe("C:\\Windows\\System32;C:\\cloudflared.exe;C:;C:\\Program Files\\nodejs");
  });

  it("dedupes case-sensitively on POSIX", () => {
    expect(mergePathValues("/usr/local/bin:/usr/bin", "/usr/bin:/USR/BIN", "linux")).toBe(
      "/usr/local/bin:/usr/bin:/USR/BIN",
    );
    expect(mergePathValues("/opt/bin :/opt/bin", "/opt/bin :/usr/bin", "linux")).toBe(
      "/opt/bin :/opt/bin:/usr/bin",
    );
    expect(mergePathValues('/opt/bin"', "/opt/bin", "linux")).toBe('/opt/bin":/opt/bin');
  });
});

effectIt.layer(NodeServices.layer)("resolveCommandPath", (it) => {
  it.effect.skipIf(isWindowsHost)(
    "finds executables in a relative POSIX PATH directory ending in whitespace",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-path-" })
          .pipe(Effect.flatMap(fs.realPath));
        const entry = 'bin \u00a0"';
        const directory = path.join(cwd, entry);
        const executable = path.join(directory, "audit-command");
        yield* fs.makeDirectory(directory);
        yield* fs.writeFileString(executable, "#!/bin/sh\n", { mode: 0o755 });

        const resolveExecutable = yield* SpawnExecutableResolution;
        for (const [pathEntry, childCwd, expected] of [
          [
            path.relative(process.cwd(), directory),
            undefined,
            path.relative(process.cwd(), executable),
          ],
          [entry, cwd, executable],
        ] as const) {
          const env = { PATH: pathEntry };
          expect(
            yield* resolveCommandPath("audit-command", { env, cwd: childCwd }).pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(CommandResolutionCache, new Map()),
            ),
          ).toBe(expected);
          expect(
            yield* Effect.promise(async () =>
              resolveExecutable("audit-command", "linux", env, childCwd),
            ),
          ).toBe(expected);
        }
      }),
  );

  const recordProbes = (env: NodeJS.ProcessEnv) =>
    Effect.gen(function* () {
      const probed: Array<string> = [];
      const result = yield* resolveCommandPath("definitely-not-installed", { env }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provide(
          FileSystem.layerNoop({
            stat: (filePath) =>
              Effect.sync(() => {
                probed.push(filePath);
                // No mtime, so no listing: every candidate is probed directly.
                return { type: "Directory", mtime: Option.none() } as FileSystem.File.Info;
              }),
          }),
        ),
      );

      expect(result).toBeNull();
      return probed;
    });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "follows directory links before parent components as the child process does",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(cwd, "selected", "child"), { recursive: true });
        yield* fs.symlink("selected/child", path.join(cwd, "linked"));
        yield* fs.writeFileString(path.join(cwd, "which-launcher"), "#!/bin/sh\necho lexical\n", {
          mode: 0o700,
        });
        const env = { PATH: "linked/.." };
        for (const command of ["./linked/../which-launcher", "which-launcher"]) {
          const resolve = resolveCommandPath(command, { cwd, env }).pipe(
            Effect.provideService(CommandResolutionCache, new Map()),
          );
          expect(NodeChildProcess.spawnSync(command, [], { cwd, env }).error?.message).toMatch(
            /ENOENT/,
          );
          expect(yield* resolve).toBeNull();
        }
        yield* fs.writeFileString(
          path.join(cwd, "selected", "which-launcher"),
          "#!/bin/sh\necho physical\n",
          { mode: 0o700 },
        );
        for (const command of ["./linked/../which-launcher", "which-launcher"]) {
          const resolved = yield* resolveCommandPath(command, { cwd, env }).pipe(
            Effect.provideService(CommandResolutionCache, new Map()),
          );
          expect(resolved).not.toBeNull();
          expect(NodeChildProcess.execFileSync(resolved!, [], { cwd, env, encoding: "utf8" })).toBe(
            "physical\n",
          );
        }
      }),
  );
  it.effect("still visits a PATH entry that differs only in case", () =>
    Effect.gen(function* () {
      const probed = yield* recordProbes({
        PATH: "C:\\bin;C:\\BIN",
        PATHEXT: ".COM;.EXE",
      });

      // Windows PATH directories can be case-sensitive; preserve both spellings.
      expect(probed.filter((file) => file.includes("definitely-not-installed"))).toHaveLength(8);
    }),
  );

  it.effect.each(["audit-command", "audit-command.CMD"])(
    "resolves lowercase executable files for %s in a case-sensitive Windows PATH directory",
    (command) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-case-sensitive-path-" });
        const executable = path.join(cwd, "audit-command.cmd");
        yield* fs.writeFileString(executable, "@echo off\n");

        const decoy = path.join(cwd, "audit-command.exe");
        yield* fs.writeFileString(decoy, "");
        for (const key of ["PATHEXT", "PathExt", "pathext"]) {
          const resolved = yield* resolveCommandPath(command, {
            env: { PATH: cwd, [key]: ".CMD" },
          }).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(CommandResolutionCache, new Map()),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              stat: (filePath) =>
                fs.stat(
                  [cwd, executable, decoy].includes(filePath)
                    ? filePath
                    : path.join(cwd, "missing"),
                ),
            }),
          );
          expect(resolved).toBe(executable);
        }
      }),
  );

  // Seconds; the tests below run their clock a minute later, past the window in which a listing is not kept.
  const AGED_MTIME = 4_102_444_800;
  const afterAgedMtime = TestClock.setTime((AGED_MTIME + 60) * 1000);

  it.effect("reuses PATH listings across lookups until a directory changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* fs.makeTempDirectoryScoped();
      const second = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(first, "cursor.CMD"), "");
      yield* fs.writeFileString(path.join(first, "MyToolLongName.cmd"), "");
      yield* fs.writeFileString(path.join(second, "cursor.EXE"), "");
      yield* fs.utimes(first, AGED_MTIME, AGED_MTIME);
      yield* fs.utimes(second, AGED_MTIME, AGED_MTIME);
      yield* afterAgedMtime;
      const env = { PATH: `${first};${second}`, PATHEXT: ".EXE;.CMD" };
      // Windows resolves an 8.3 alias that a directory listing never names.
      const alias = path.join(first, "MYTOOL~1.CMD");
      const probed: Array<string> = [];
      const listed: Array<string> = [];
      yield* Effect.gen(function* () {
        expect(yield* resolveCommandPath("cursor", { env })).toBe(path.join(first, "cursor.CMD"));
        expect(yield* isCommandAvailable("absent", { env })).toBe(false);
        expect(yield* isCommandAvailable("also-absent", { env })).toBe(false);
        expect(yield* resolveCommandPath("MYTOOL~1", { env })).toBe(alias);
        expect(listed).toEqual([first, second]);
        yield* fs.writeFileString(path.join(second, "late.EXE"), "");
        yield* fs.utimes(second, AGED_MTIME + 30, AGED_MTIME + 30);
        expect(yield* resolveCommandPath("late", { env })).toBe(path.join(second, "late.EXE"));
        expect(listed).toEqual([first, second, second]);
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) => {
            if (file !== first && file !== second) probed.push(file);
            return fs.stat(file === alias ? path.join(first, "MyToolLongName.cmd") : file);
          },
          readDirectory: (directory, options) => {
            listed.push(directory);
            return fs.readDirectory(directory, options);
          },
        }),
      );
      expect(probed).toEqual([
        path.join(first, "cursor.CMD"),
        path.join(first, "MYTOOL~1.EXE"),
        path.join(first, "MYTOOL~1.exe"),
        alias,
        path.join(second, "late.EXE"),
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );

  it.effect.each([
    { name: "a cached miss", invalidateDuringScan: false },
    { name: "a scan the invalidation overtook", invalidateDuringScan: true },
  ])("finds a command installed after $name once lookups are invalidated", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const executable = path.join(cwd, "codex.CMD");
      const env = { PATH: cwd, PATHEXT: ".CMD" };
      let installing = scenario.invalidateDuringScan;

      expect(
        yield* resolveCommandPath("codex", { env }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) =>
              Effect.gen(function* () {
                if (installing && directory === cwd) {
                  installing = false;
                  // The install finishes while this scan still sees the old PATH.
                  yield* invalidateCommandResolutions();
                }
                return yield* fs.readDirectory(directory);
              }),
            stat: (file) =>
              Effect.gen(function* () {
                if (installing && file === executable) {
                  installing = false;
                  // The install finishes while this scan still sees the old PATH.
                  yield* invalidateCommandResolutions();
                }
                return yield* fs.stat(file);
              }),
          }),
        ),
      ).toBeNull();
      yield* fs.writeFileString(executable, "@echo off\n");
      if (!scenario.invalidateDuringScan) yield* invalidateCommandResolutions();

      expect(yield* resolveCommandPath("codex", { env })).toBe(executable);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );

  it.effect("does not keep the listing of a PATH directory that changed moments ago", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.utimes(directory, AGED_MTIME + 59, AGED_MTIME + 59);
      yield* afterAgedMtime;
      const env = { PATH: directory, PATHEXT: ".CMD" };
      let listings = 0;
      yield* Effect.gen(function* () {
        expect(yield* isCommandAvailable("absent", { env })).toBe(false);
        expect(yield* isCommandAvailable("also-absent", { env })).toBe(false);
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (target, options) => {
            listings += 1;
            return fs.readDirectory(target, options);
          },
        }),
      );
      expect(listings).toBe(2);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );

  // A POSIX directory joined with win32 separators names nothing, so this needs a Windows host.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "relists a changed PATH directory in the spawn resolver",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(directory, "cursor.CMD"), "");
        yield* fs.utimes(directory, 946_684_800, 946_684_800);
        const env = { PATH: directory, PATHEXT: ".EXE;.CMD" };
        const resolveExecutable = yield* SpawnExecutableResolution;
        expect(yield* Effect.promise(async () => resolveExecutable("cursor", "win32", env))).toBe(
          path.join(directory, "cursor.CMD"),
        );
        expect(
          yield* Effect.promise(async () => resolveExecutable("late", "win32", env)),
        ).toBeUndefined();
        yield* fs.writeFileString(path.join(directory, "late.EXE"), "");
        yield* fs.utimes(directory, 946_684_830, 946_684_830);
        expect(yield* Effect.promise(async () => resolveExecutable("late", "win32", env))).toBe(
          path.join(directory, "late.EXE"),
        );
      }),
  );

  // Candidates are checked against the process cwd, so the lookup runs in a child with a temp cwd.
  const resolveInChild = `
import { createRequire } from "node:module";
const [shellPath, command, rawPaths, rawGitPaths, gitShim, xcodeGit] = process.argv.slice(1);
const requireFromShell = createRequire(shellPath);
const Effect = await import(requireFromShell.resolve("effect/Effect"));
const { layer } = await import(requireFromShell.resolve("@effect/platform-node/NodeServices"));
const HostProcess = await import(shellPath.replace(/shell\\.ts$/, "HostProcess.ts"));
const Shell = await import(shellPath);
const resolved = {};
const resolvedGit = {};
const defaultResolver = Shell.SpawnExecutableResolution.defaultValue();
const resolveExecutable = async (...args) => {
  const found = await defaultResolver(...args);
  return found === gitShim ? "/usr/bin/git" : found;
};
const locateXcodeGit = () => xcodeGit;
await Effect.runPromise(Effect.gen(function* () {
  const caches = new Map();
  for (const [label, { PATH, cwd, cacheGroup }] of Object.entries(JSON.parse(rawPaths))) {
    process.chdir(cwd);
    let cache = caches.get(cacheGroup);
    if (!cache) caches.set(cacheGroup, cache = new Map());
    resolved[label] = {
      effect: yield* Shell.resolveCommandPath(command, { env: { PATH } }).pipe(
        Effect.provideService(HostProcess.Platform, process.platform),
        Effect.provideService(Shell.CommandResolutionCache, cache),
      ),
      spawn: (yield* Effect.promise(async () => Shell.SpawnExecutableResolution.defaultValue()(command, process.platform, { PATH }))) ?? null,
    };
  }
  for (const [label, { PATH, cwd, cacheGroup }] of Object.entries(JSON.parse(rawGitPaths))) {
    process.chdir(cwd);
    let cache = caches.get(cacheGroup);
    if (!cache) caches.set(cacheGroup, cache = new Map());
    resolvedGit[label] = yield* Shell.resolveSpawnCommand("git", ["status"], { env: { PATH } }).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(Shell.SpawnExecutableResolution, resolveExecutable),
      Effect.provideService(Shell.XcodeGitLocation, locateXcodeGit),
      Effect.provideService(Shell.CommandResolutionCache, cache),
    );
  }
}).pipe(Effect.provide(layer)));
console.log(JSON.stringify({ resolved, resolvedGit }));
`;

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "searches the current directory for empty POSIX PATH components across cached lookups",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Real paths: the child's process.cwd() reports them, and anchored matches start with it.
        const cwd = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-empty-path-cwd-" }),
        );
        const listed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-empty-path-listed-" });
        const empty = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-empty-path-absent-" }),
        );
        const command = "t3-empty-path-cli";
        const inCwd = path.join(cwd, command);
        const inListed = path.join(listed, command);
        const gitShim = path.join(listed, "git");
        const xcodeGit = path.join(listed, "xcode-git");
        yield* fs.writeFileString(inCwd, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(inListed, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(path.join(cwd, "git"), "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(gitShim, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(xcodeGit, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.utimes(cwd, 4_102_444_800, 4_102_444_800);
        yield* fs.utimes(empty, 4_102_444_800, 4_102_444_800);
        const missing = path.join(cwd, "missing");

        const searches = {
          dot: { PATH: ".", expected: inCwd },
          leading: { PATH: `:${missing}`, expected: inCwd },
          trailing: { PATH: `${missing}:`, expected: inCwd },
          interior: { PATH: `${missing}::${missing}-2`, expected: inCwd },
          leadingBeforeListed: { PATH: `:${listed}`, expected: inCwd },
          listedBeforeTrailing: { PATH: `${listed}:`, expected: inListed },
          dotBeforeEmpty: { PATH: `.:${missing}:`, expected: inCwd },
          emptyBeforeDot: { PATH: `:.:${missing}`, expected: inCwd },
          entirelyEmpty: { PATH: "", expected: null },
          whitespaceOnly: { PATH: `${missing}: `, expected: null },
        };

        const cachedSearches = {
          cachedMiss: { PATH: `:${missing}`, cwd: empty, cacheGroup: "miss", expected: null },
          afterMiss: { PATH: `:${missing}`, cwd, cacheGroup: "miss", expected: inCwd },
          cachedHit: { PATH: `:${missing}`, cwd, cacheGroup: "hit", expected: inCwd },
          afterHit: { PATH: `:${missing}`, cwd: empty, cacheGroup: "hit", expected: null },
          cachedListed: {
            PATH: `:${listed}`,
            cwd: empty,
            cacheGroup: "listed",
            expected: inListed,
          },
          beforeListed: { PATH: `:${listed}`, cwd, cacheGroup: "listed", expected: inCwd },
          cachedLocal: { PATH: `:${listed}`, cwd, cacheGroup: "local", expected: inCwd },
          afterLocal: { PATH: `:${listed}`, cwd: empty, cacheGroup: "local", expected: inListed },
        };
        const entries = [
          ...Object.entries(cachedSearches),
          ...Object.entries(searches).map(
            ([label, row]) => [label, { ...row, cwd, cacheGroup: label }] as const,
          ),
        ];
        const gitEntries = ["", "."].flatMap((entry) => {
          const PATH = `${entry}:${listed}`;
          // An empty entry launches the local git it found; "." keeps its relative spelling.
          const localGit = entry === "" ? path.join(cwd, "git") : "git";
          return [
            { PATH, cwd: empty, cacheGroup: `xcode-first-${entry}`, expected: xcodeGit },
            { PATH, cwd, cacheGroup: `xcode-first-${entry}`, expected: localGit },
            { PATH, cwd, cacheGroup: `local-first-${entry}`, expected: localGit },
            { PATH, cwd: empty, cacheGroup: `local-first-${entry}`, expected: xcodeGit },
          ];
        });
        // A match from an absolute entry stays bare `git`, even when PATH also has a relative entry.
        gitEntries.push({ PATH: `.:${cwd}`, cwd: empty, cacheGroup: "absolute", expected: "git" });
        const stdout = NodeChildProcess.execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            resolveInChild,
            path.join(import.meta.dirname, "shell.ts"),
            command,
            JSON.stringify(
              Object.fromEntries(
                entries.map(([label, row]) => [
                  label,
                  {
                    PATH: row.PATH,
                    cwd: row.cwd,
                    cacheGroup: row.cacheGroup,
                  },
                ]),
              ),
            ),
            JSON.stringify(gitEntries),
            gitShim,
            xcodeGit,
          ],
          { cwd, encoding: "utf8", env: {} },
        );
        const {
          resolved,
          resolvedGit,
        }: {
          resolved: Record<string, { effect: string | null; spawn: string | null }>;
          resolvedGit: Record<string, { command: string; args: string[] }>;
        } = JSON.parse(stdout);

        // A relative result is relative to the child's cwd.
        const anchored = (found: string | null, directory: string) =>
          found === null ? null : path.resolve(directory, found);
        const directories = Object.fromEntries(entries.map(([label, row]) => [label, row.cwd]));
        expect(
          Object.fromEntries(
            Object.entries(resolved).map(([label, found]) => {
              const directory = directories[label];
              if (directory === undefined) throw new Error(`Unexpected resolver case: ${label}`);
              return [
                label,
                {
                  effect: anchored(found.effect, directory),
                  spawn: anchored(found.spawn, directory),
                },
              ];
            }),
          ),
        ).toEqual(
          Object.fromEntries(
            entries.map(([label, row]) => [label, { effect: row.expected, spawn: row.expected }]),
          ),
        );
        // A match through an empty component comes back absolute, so callers can launch it from
        // another cwd or through a wrapper; a literal "." keeps main's relative spelling.
        for (const label of [
          "leading",
          "trailing",
          "interior",
          "leadingBeforeListed",
          "afterMiss",
          "cachedHit",
          "beforeListed",
          "cachedLocal",
          "emptyBeforeDot",
        ]) {
          expect(resolved[label], label).toEqual({ effect: inCwd, spawn: inCwd });
        }
        for (const label of ["dot", "dotBeforeEmpty"]) {
          expect(resolved[label], label).toEqual({ effect: command, spawn: command });
        }
        expect(resolvedGit).toEqual(
          Object.fromEntries(
            gitEntries.map((row, index) => [
              String(index),
              { command: row.expected, args: ["status"] },
            ]),
          ),
        );
      }),
  );

  // Deleting the working directory makes process.cwd() throw, so this also runs in a child.
  const resolveWithoutCwd = `
import { createRequire } from "node:module";
import * as NodeFS from "node:fs";
const [shellPath, command, PATH, removed, gitShim, xcodeGit] = process.argv.slice(1);
const requireFromShell = createRequire(shellPath);
const Effect = await import(requireFromShell.resolve("effect/Effect"));
const { layer } = await import(requireFromShell.resolve("@effect/platform-node/NodeServices"));
const HostProcess = await import(shellPath.replace(/shell\\.ts$/, "HostProcess.ts"));
const Shell = await import(shellPath);
const defaultResolver = Shell.SpawnExecutableResolution.defaultValue();
const resolveExecutable = async (...args) => {
  const found = await defaultResolver(...args);
  return found === gitShim ? "/usr/bin/git" : found;
};
process.chdir(removed);
NodeFS.rmdirSync(removed);
const cache = new Map();
const result = await Effect.runPromise(Effect.gen(function* () {
  const effect = yield* Shell.resolveCommandPath(command, { env: { PATH } }).pipe(
    Effect.provideService(HostProcess.Platform, process.platform),
  );
  const git = yield* Shell.resolveSpawnCommand("git", ["status"], { env: { PATH } }).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(Shell.SpawnExecutableResolution, resolveExecutable),
    Effect.provideService(Shell.XcodeGitLocation, () => xcodeGit),
  );
  return { effect, git: git.command };
}).pipe(
  Effect.provideService(Shell.CommandResolutionCache, cache),
  Effect.provide(layer),
));
console.log(JSON.stringify({ ...result, cached: cache.size }));
`;

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "searches absolute PATH entries and caches nothing when the working directory is gone",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const listed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gone-cwd-listed-" });
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gone-cwd-parent-" });
        const removed = path.join(parent, "removed");
        yield* fs.makeDirectory(removed);
        const command = "t3-gone-cwd-cli";
        const inListed = path.join(listed, command);
        const gitShim = path.join(listed, "git");
        const xcodeGit = path.join(listed, "xcode-git");
        yield* fs.writeFileString(inListed, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(gitShim, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(xcodeGit, "#!/bin/sh\n", { mode: 0o755 });

        const stdout = NodeChildProcess.execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            resolveWithoutCwd,
            path.join(import.meta.dirname, "shell.ts"),
            command,
            `:${listed}`,
            removed,
            gitShim,
            xcodeGit,
          ],
          { cwd: parent, encoding: "utf8", env: {} },
        );

        expect(JSON.parse(stdout)).toEqual({ effect: inListed, git: xcodeGit, cached: 0 });
      }),
  );

  // Node caches process.cwd(), so after a rename it names a path that no longer exists.
  const resolveAfterRename = `
import { createRequire } from "node:module";
import * as NodeFS from "node:fs";
const [shellPath, command, cwd, renamed] = process.argv.slice(1);
const requireFromShell = createRequire(shellPath);
const Effect = await import(requireFromShell.resolve("effect/Effect"));
const { layer } = await import(requireFromShell.resolve("@effect/platform-node/NodeServices"));
const HostProcess = await import(shellPath.replace(/shell\\.ts$/, "HostProcess.ts"));
const Shell = await import(shellPath);
process.chdir(cwd);
process.cwd();
NodeFS.renameSync(cwd, renamed);
const resolved = await Effect.runPromise(
  Shell.resolveCommandPath(command, { env: { PATH: "bin" } }).pipe(
    Effect.provideService(HostProcess.Platform, process.platform),
    Effect.provideService(Shell.CommandResolutionCache, new Map()),
    Effect.provide(layer),
  ),
);
console.log(JSON.stringify(resolved));
`;

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "resolves a relative PATH entry after the working directory is renamed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-renamed-cwd-" });
        const cwd = path.join(parent, "before");
        const command = "t3-renamed-cwd-cli";
        yield* fs.makeDirectory(path.join(cwd, "bin"), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, "bin", command), "#!/bin/sh\n", { mode: 0o755 });

        const stdout = NodeChildProcess.execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            resolveAfterRename,
            path.join(import.meta.dirname, "shell.ts"),
            command,
            cwd,
            path.join(parent, "after"),
          ],
          { cwd: parent, encoding: "utf8", env: {} },
        );

        expect(JSON.parse(stdout)).toBe(path.join("bin", command));
      }),
  );
});

describe("runsGitWithoutConsole", () => {
  const git = "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe";

  it.each([
    [["rev-parse", "--git-path", "index"], true],
    [["rev-parse", "--git-common-dir", "--show-toplevel"], true],
    [
      [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
        "--git-common-dir",
        "--show-toplevel",
      ],
      true,
    ],
    [["--git-dir", "C:\\repo\\.git", "symbolic-ref", "refs/remotes/origin/HEAD"], true],
    [["remote", "get-url", "--", "origin"], true],
    [["config", "--get", "branch.main.pushRemote"], true],
    [["symbolic-ref", "--quiet", "HEAD"], true],
    [["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], true],
    [["rev-parse", "HEAD"], false],
    [["symbolic-ref", "HEAD", "refs/heads/x"], false],
    [["symbolic-ref", "-qd", "refs/remotes/origin/HEAD"], false],
    [["config", "--get", "--edit"], false],
    [["-c", "core.pager=x", "config", "--get", "user.name"], false],
  ])("Git for Windows %j without a console: %s", (args, expected) => {
    expect(runsGitWithoutConsole("win32", git, args)).toBe(expected);
  });

  it.each([
    ["win32", "C:\\Program Files\\Git\\cmd\\git.exe"],
    ["win32", "C:\\Users\\x\\scoop\\shims\\git.exe"],
    ["linux", git],
  ] as const)("keeps the console on %s for %s", (platform, executable) => {
    expect(runsGitWithoutConsole(platform, executable, ["rev-parse", "--show-toplevel"])).toBe(
      false,
    );
  });
});

effectIt.layer(NodeServices.layer)("resolveMatchingLauncher", (it) => {
  it.effect(
    "rejects case-distinct directory entries even when both names are hard links to one executable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const selected = path.join(root, "Codex.exe");
        const configured = path.join(root, "CODEX.exe");
        yield* fs.writeFileString(selected, "launcher");
        if (!(yield* fs.exists(configured))) {
          yield* fs.link(selected, configured);
          expect(yield* resolveMatchingLauncher(selected, configured)).toBeNull();
          return;
        }
        // Simulate the case-sensitive directory's two hard-link entries on a case-insensitive test volume.
        const directory: { readdir(path: string): Promise<string[]> } = NodeFS.promises;
        const listing = vi
          .spyOn(directory, "readdir")
          .mockResolvedValue(["Codex.exe", "CODEX.exe"]);
        try {
          expect(yield* resolveMatchingLauncher(selected, configured)).toBeNull();
        } finally {
          listing.mockRestore();
        }
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
  it.effect("uses the actual identity of case variants in the launcher directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const selected = path.join(root, "Codex.exe");
      const configured = path.join(root, "CODEX.exe");
      yield* fs.writeFileString(selected, "selected");
      const caseInsensitive = yield* fs.exists(configured);
      if (!caseInsensitive) yield* fs.writeFileString(configured, "configured");
      const match = yield* resolveMatchingLauncher(selected, configured);
      if (caseInsensitive) {
        expect(path.basename(match!)).toBe("Codex.exe");
      } else {
        expect(match).toBeNull();
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});

describe("preferGitForWindowsBinary", () => {
  const files =
    (...paths: Array<string>) =>
    (filePath: string) =>
      paths.includes(filePath);

  it("runs the git.exe Git for Windows' launcher would start", () => {
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.EXE",
        {},
        files(
          "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe",
          "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
        ),
      ),
    ).toBe("C:\\Program Files\\Git\\ucrt64\\bin\\git.exe");
    expect(
      preferGitForWindowsBinary(
        "D:\\PortableGit\\bin\\git.exe",
        {},
        files("D:\\PortableGit\\mingw64\\bin\\git.exe"),
      ),
    ).toBe("D:\\PortableGit\\mingw64\\bin\\git.exe");
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.exe",
        {},
        files("C:\\Program Files\\Git\\clangarm64\\bin\\git.exe"),
      ),
    ).toBe("C:\\Program Files\\Git\\clangarm64\\bin\\git.exe");
  });

  it("keeps the launcher when MSYSTEM is set", () => {
    // git.exe adds hook dependencies to PATH only when MSYSTEM is unset.
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.exe",
        { MSYSTEM: "MINGW64" },
        files("C:\\Program Files\\Git\\mingw64\\bin\\git.exe"),
      ),
    ).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
  });

  it("leaves other gits and other launchers alone", () => {
    const everything = () => true;
    expect(preferGitForWindowsBinary("C:\\Users\\me\\scoop\\shims\\git.exe", {}, everything)).toBe(
      "C:\\Users\\me\\scoop\\shims\\git.exe",
    );
    expect(preferGitForWindowsBinary("C:\\Program Files\\Git\\cmd\\gitk.exe", {}, everything)).toBe(
      "C:\\Program Files\\Git\\cmd\\gitk.exe",
    );
  });
});

describe("gitForWindowsBash", () => {
  const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
  const isBash = (filePath: string) => filePath === bash;

  it.each([
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files\\Git\\bin\\git.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
  ])("finds Git Bash from %s", (git) => {
    expect(gitForWindowsBash(git, isBash)).toBe(bash);
  });

  it("finds nothing without a Git for Windows bash", () => {
    expect(gitForWindowsBash("C:\\Users\\me\\scoop\\shims\\git.exe", isBash)).toBeUndefined();
    expect(gitForWindowsBash("C:\\Program Files\\Git\\cmd\\gitk.exe", () => true)).toBeUndefined();
  });
});

// Byte for byte what `npm install -g opencode-ai` writes as `opencode.cmd`.
const NPM_OPENCODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
  "",
].join("\r\n");

describe("npmShimExecutable", () => {
  const shimPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd";
  const executable =
    "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe";
  const exists = (filePath: string) => filePath === executable;

  it("finds the executable npm's shim runs", () => {
    expect(npmShimExecutable(shimPath, () => NPM_OPENCODE_SHIM, exists)).toBe(executable);
    expect(
      npmShimExecutable(shimPath.replace(".cmd", ".CMD"), () => NPM_OPENCODE_SHIM, exists),
    ).toBe(executable);
  });

  it("keeps a shim that does more than run the executable", () => {
    const withSetting = NPM_OPENCODE_SHIM.replace(
      "SETLOCAL",
      "SETLOCAL\r\nSET OPENCODE_CONFIG=C:\\x",
    );
    expect(npmShimExecutable(shimPath, () => withSetting, exists)).toBeUndefined();
    const nodeScript = NPM_OPENCODE_SHIM.replace(
      '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
      '"%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*',
    );
    expect(
      npmShimExecutable(
        shimPath,
        () => nodeScript,
        () => true,
      ),
    ).toBeUndefined();
  });

  it("keeps a shim CMD would read differently", () => {
    // CMD preserves trailing SET whitespace, changing the executable path.
    for (const suffix of ["\u00a0", "\t", " "]) {
      const altered = NPM_OPENCODE_SHIM.replace("SET dp0=%~dp0", `SET dp0=%~dp0${suffix}`);
      expect(
        npmShimExecutable(
          shimPath,
          () => altered,
          () => true,
        ),
      ).toBeUndefined();
    }
    const nonBreakingSeparator = NPM_OPENCODE_SHIM.replace(
      'opencode.exe"   %*',
      'opencode.exe"\u00a0%*',
    );
    expect(
      npmShimExecutable(
        shimPath,
        () => nonBreakingSeparator,
        () => true,
      ),
    ).toBeUndefined();
    const indented = NPM_OPENCODE_SHIM.replace("SETLOCAL", "  SETLOCAL");
    expect(
      npmShimExecutable(
        shimPath,
        () => indented,
        () => true,
      ),
    ).toBeUndefined();
  });

  it("keeps the shim when its executable is missing or it is not a .cmd", () => {
    expect(
      npmShimExecutable(
        shimPath,
        () => NPM_OPENCODE_SHIM,
        () => false,
      ),
    ).toBeUndefined();
    expect(
      npmShimExecutable(
        shimPath,
        () => undefined,
        () => true,
      ),
    ).toBeUndefined();
    expect(
      npmShimExecutable(
        shimPath.replace(".cmd", ".bat"),
        () => NPM_OPENCODE_SHIM,
        () => true,
      ),
    ).toBeUndefined();
  });
});

effectIt.layer(NodeServices.layer)("resolveSpawnCommand", (it) => {
  it.effect("yields while discovering a Windows executable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spawn-" });
        const executable = path.join(directory, "tool.EXE");
        yield* fs.writeFileString(executable, "");
        let settled = false;
        const pending = Promise.resolve(
          SpawnExecutableResolution.defaultValue()(executable, "win32", { PATHEXT: ".EXE;.CMD" }),
        ).then((value) => {
          settled = true;
          return value;
        });
        try {
          yield* Effect.promise(() => Promise.resolve());
          expect(settled).toBe(false);
        } finally {
          expect(yield* Effect.promise(() => pending)).toBe(executable);
        }
      }),
    ),
  );

  it.effect("preserves PATH and PATHEXT order and discovers executables after a miss", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spawn-" });
        const fixture = NodePath.join(directory, "tool.EXE");
        yield* fs.writeFileString(fixture, "");
        const stat = yield* Effect.promise(() => NodeFS.promises.stat(fixture));
        const files = new Set<string>();
        using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (candidate) => {
          if (!files.has(String(candidate))) throw new Error("not found");
          return stat;
        });
        const lookup = resolveSpawnCommand("tool", ["status"], {
          env: { PATH: "C:\\first;C:\\later", PATHEXT: ".EXE;.CMD" },
        });
        expect((yield* lookup).command).toBe("tool");
        files.add("C:\\first\\tool.CMD");
        files.add("C:\\first\\tool.EXE");
        files.add("C:\\later\\tool.EXE");
        expect(yield* lookup).toEqual({
          command: "C:\\first\\tool.EXE",
          args: ["status"],
        });
        files.delete("C:\\first\\tool.EXE");
        expect((yield* lookup).command).toBe("C:\\first\\tool.EXE");
        expect(
          yield* Effect.promise(async () =>
            SpawnExecutableResolution.defaultValue()("tool", "win32", {
              PATH: "C:\\first;C:\\later",
              PATHEXT: ".EXE;.CMD",
            }),
          ),
        ).toBe("C:\\first\\tool.CMD");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      ),
    ),
  );

  it.effect("runs Windows executables directly without a shell", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand("node.exe", ["script.js", "hello & goodbye"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      );

      expect(command).toEqual({
        command: "node.exe",
        args: ["script.js", "hello & goodbye"],
      });
    }),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "runs the executable behind an npm shim directly when asked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const prefix = yield* fs.makeTempDirectoryScoped({ prefix: "t3-npm-shim-" });
        const shim = path.join(prefix, "opencode.cmd");
        const executable = path.join(prefix, "node_modules", "opencode-ai", "bin", "opencode.exe");
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "");
        yield* fs.writeFileString(shim, NPM_OPENCODE_SHIM);
        const resolve = (bypassNpmShim: boolean) =>
          resolveSpawnCommand("opencode", ["serve", "--port=4096"], {
            env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
            bypassNpmShim,
          }).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(CommandResolutionCache, new Map()),
            Effect.provideService(SpawnExecutableResolution, () => shim),
          );

        expect(yield* resolve(true)).toEqual({
          command: executable,
          args: ["serve", "--port=4096"],
        });
        expect((yield* resolve(false)).batchEnv).toBeDefined();
      }),
  );

  it.effect.runIf(isWindowsHost)(
    "runs a batch shim and passes a literal %USERNAME% path without expanding either",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-batch-" });
        const folder = NodePath.join(root, "%USERNAME%", "A & B (tools)!");
        yield* fs.makeDirectory(folder, { recursive: true });
        const shim = NodePath.join(folder, "tool.bat");
        yield* fs.writeFileString(
          shim,
          '@echo off\r\nif defined T3CODE_BATCH exit /b 1\r\necho "%~1">"%~dp0result.txt"\r\n',
        );
        const target = NodePath.join(folder, "%USERNAME%.txt");
        const launch = yield* resolveSpawnCommand(shim, [target]);
        const run = NodeChildProcess.spawnSync(launch.command, launch.args, {
          env: { ...process.env, USERNAME: "expanded", ...launch.batchEnv },
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        expect((yield* fs.readFileString(NodePath.join(folder, "result.txt"))).trim()).toBe(
          `"${target}"`,
        );
      }),
  );

  it.effect("keeps the Windows command shim and its arguments out of cmd.exe command text", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand(
        "vp",
        [
          "run",
          "value & calc",
          "%PATH%",
          'quote"value',
          "C:\\dir with space\\",
          'slash\\"quote',
          "x|y<z>^",
        ],
        { env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" } },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(
          SpawnExecutableResolution,
          () => "C:\\%USERNAME%\\Program Files\\npm & tools\\vp.cmd",
        ),
      );

      expect([command.command, ...command.args].join(" ")).not.toContain("USERNAME");
      expect(command).toEqual({
        command: "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/v:off", "/c", "set", "T3CODE_BATCH=&", "%T3CODE_BATCH%"],
        batchEnv: {
          T3CODE_BATCH: [
            String.raw`^"C:\%USERNAME%\Program^ Files\npm^ ^&^ tools\vp.cmd^"`,
            String.raw`^"run^"`,
            String.raw`^"value^ ^&^ calc^"`,
            String.raw`^"%PATH%^"`,
            String.raw`^"quote\^"value^"`,
            String.raw`^"C:\dir^ with^ space\\^"`,
            String.raw`^"slash\\\^"quote^"`,
            String.raw`^"x^|y^<z^>^^^"`,
          ].join(" "),
        },
      });
    }),
  );

  it("adds the batch variable without changing which host variables the child inherits", () => {
    const batchEnv = { T3CODE_BATCH: "example.cmd" };
    const launch = { command: "cmd.exe", args: ["/c", "%T3CODE_BATCH%"], batchEnv };
    const env = { PATH: "tools", T3CODE_BATCH: "stale" };
    expect(makeResolvedCommand(launch).options).toMatchObject({
      env: batchEnv,
      extendEnv: true,
      shell: false,
    });
    expect(makeResolvedCommand(launch, { env }).options).toMatchObject({
      env: { PATH: "tools", ...batchEnv },
      extendEnv: false,
    });
    expect(makeResolvedCommand(launch, { env, extendEnv: true }).options).toMatchObject({
      env: { PATH: "tools", ...batchEnv },
      extendEnv: true,
    });
  });

  it.effect("resolves against the effective environment when extending host env", () =>
    Effect.gen(function* () {
      let resolvedEnvironment: NodeJS.ProcessEnv | undefined;
      yield* resolveSpawnCommand("codex", ["app-server"], {
        env: { CODEX_HOME: "C:\\Users\\tester\\.codex" },
        extendEnv: true,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(HostProcess.Environment, {
          PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        }),
        Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) => {
          resolvedEnvironment = env;
          return "C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd";
        }),
      );

      expect(resolvedEnvironment).toEqual({
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        CODEX_HOME: "C:\\Users\\tester\\.codex",
      });
    }),
  );

  describe("macOS git", () => {
    // Files that exist, the git first on PATH, and what `xcrun --find git` prints.
    const setup = (options: {
      readonly platform?: NodeJS.Platform;
      readonly gitOnPath: string;
      readonly xcrunGit: string | undefined;
    }) => {
      const files = new Set([options.gitOnPath, ...(options.xcrunGit ? [options.xcrunGit] : [])]);
      const host = { xcrunGit: options.xcrunGit, xcrunCalls: 0 };
      const resolve = resolveSpawnCommand("git", ["status"], { env: { PATH: "/fake/bin" } }).pipe(
        Effect.map((resolved) => resolved.command),
        Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
        Effect.provideService(SpawnExecutableResolution, (command) =>
          command === "git" ? options.gitOnPath : files.has(command) ? command : undefined,
        ),
        Effect.provideService(XcodeGitLocation, () => {
          host.xcrunCalls += 1;
          return host.xcrunGit;
        }),
      );
      return { files, host, resolve };
    };

    const XCODE_GIT = "/Applications/Xcode.app/Contents/Developer/usr/bin/git";

    it.effect("runs the git behind the xcrun shim and looks it up once", () =>
      Effect.gen(function* () {
        const { host, resolve } = setup({ gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(host.xcrunCalls).toBe(1);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect(
      "looks up git in the spawn directory and scopes cached relative PATH results to it",
      () =>
        Effect.gen(function* () {
          const check = (cwd: string) =>
            resolveSpawnCommand("git", ["status"], { cwd, env: { PATH: "bin:/usr/bin" } });
          expect((yield* check("/no-local-git")).command).toBe(XCODE_GIT);
          expect((yield* check("/custom-git")).command).toBe("git");
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(SpawnExecutableResolution, (command, _platform, _env, cwd) =>
            command === "git"
              ? cwd === "/custom-git"
                ? "/custom-git/bin/git"
                : "/usr/bin/git"
              : command,
          ),
          Effect.provideService(XcodeGitLocation, () => XCODE_GIT),
          Effect.provideService(CommandResolutionCache, new Map()),
        ),
    );
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "uses the same literal PATH when the current working directory is omitted or explicit",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* fs.makeTempDirectoryScoped();
          const locate = vi.fn(() => "/usr/bin/true");
          for (const entry of ["", " local tools ", '"tools"']) {
            const directory = path.join(cwd, entry);
            yield* fs.makeDirectory(directory, { recursive: true });
            yield* fs.writeFileString(path.join(directory, "git"), "#!/bin/sh\nexit 0\n", {
              mode: 0o700,
            });
            const env = { PATH: entry + ":/usr/bin" };
            const expected = entry === "" ? path.join(cwd, "git") : "git";
            yield* Effect.gen(function* () {
              expect((yield* resolveSpawnCommand("git", [], { env })).command).toBe(expected);
              expect((yield* resolveSpawnCommand("git", [], { env, cwd })).command).toBe(expected);
            }).pipe(
              Effect.provideService(HostProcess.WorkingDirectory, cwd),
              Effect.provideService(HostProcess.Platform, "darwin"),
              Effect.provideService(XcodeGitLocation, locate),
              Effect.provideService(CommandResolutionCache, new Map()),
            );
          }
          expect(locate).not.toHaveBeenCalled();
        }),
    );
    it.effect("keeps git when PATH has another git or the host is not macOS", () =>
      Effect.gen(function* () {
        const homebrew = setup({ gitOnPath: "/opt/homebrew/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* homebrew.resolve).toBe("git");
        expect(homebrew.host.xcrunCalls).toBe(0);

        const linux = setup({ platform: "linux", gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* linux.resolve).toBe("git");
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect("keeps git when xcrun fails or names a missing file", () =>
      Effect.gen(function* () {
        const failed = setup({ gitOnPath: "/usr/bin/git", xcrunGit: undefined });
        expect(yield* failed.resolve).toBe("git");

        const missing = setup({ gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        missing.files.delete(XCODE_GIT);
        expect(yield* missing.resolve).toBe("git");
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect("looks git up again 30 seconds on even after the wall clock steps back", () =>
      Effect.gen(function* () {
        const { host, resolve } = setup({ gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        yield* TestClock.setTime(WALL_CLOCK_EPOCH_MS);
        expect(yield* resolve).toBe(XCODE_GIT);
        yield* TestClock.setTime(WALL_CLOCK_EPOCH_MS - WALL_CLOCK_STEP_MS);
        yield* TestClock.adjust("29 seconds");
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(host.xcrunCalls).toBe(1);
        yield* TestClock.adjust("1 second");
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(host.xcrunCalls).toBe(2);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect("looks again when the resolved git disappears", () =>
      Effect.gen(function* () {
        const betaGit = "/Applications/Xcode-beta.app/Contents/Developer/usr/bin/git";
        const { files, host, resolve } = setup({ gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* resolve).toBe(XCODE_GIT);

        files.delete(XCODE_GIT);
        files.add(betaGit);
        host.xcrunGit = betaGit;
        expect(yield* resolve).toBe(betaGit);
        expect(host.xcrunCalls).toBe(2);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );
  });

  it.effect(
    "looks a Windows command up again 30 seconds on even after the wall clock steps back",
    () =>
      Effect.gen(function* () {
        let lookups = 0;
        const resolve = resolveSpawnCommand("codex", [], {
          env: { PATH: "C:\\Tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }).pipe(
          Effect.map((resolved) => resolved.command),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, () => {
            lookups += 1;
            return "C:\\Tools\\codex.exe";
          }),
        );
        yield* TestClock.setTime(WALL_CLOCK_EPOCH_MS);
        expect(yield* resolve).toBe("C:\\Tools\\codex.exe");
        yield* TestClock.setTime(WALL_CLOCK_EPOCH_MS - WALL_CLOCK_STEP_MS);
        yield* TestClock.adjust("29 seconds");
        expect(yield* resolve).toBe("C:\\Tools\\codex.exe");
        expect(lookups).toBe(1);
        yield* TestClock.adjust("1 second");
        expect(yield* resolve).toBe("C:\\Tools\\codex.exe");
        expect(lookups).toBe(2);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
  );

  it.effect("does not fall back to a shell for unresolved Windows commands", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand("missing & calc", ["unsafe & value"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      );

      expect(command).toEqual({
        command: "missing & calc",
        args: ["unsafe & value"],
      });
    }),
  );
});

effectIt.layer(NodeServices.layer)("resolveWindowsEnvironment", (it) => {
  it.effect("uses known CLI directories as a fallback without changing shell PATH priority", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile
            ? { PATH: "C:\\Profile\\Bin" }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
      );
      const commandAvailable = vi.fn(() => Effect.succeed(true));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Shell\\Bin",
          "C:\\Windows\\System32",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
      });
      expect(readEnvironment).toHaveBeenCalledTimes(1);
      expect(readEnvironment).toHaveBeenCalledWith(["PATH"], { loadProfile: false });
      expect(commandAvailable).toHaveBeenCalledWith(
        "node",
        expect.objectContaining({ env: expect.any(Object) }),
      );
    }),
  );

  it.effect(
    "probes node with one PATH key when inherited environment records have mixed casing",
    () =>
      Effect.gen(function* () {
        const probedEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];

        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({ Path: "C:\\Stale", PATH: "C:\\Windows\\System32" }),
          () => ({ PATH: "C:\\Shell\\Bin" }),
          (_command, options) =>
            Effect.sync(() => {
              probedEnvironments.push(options?.env);
              return true;
            }),
        );

        const pathEntries = Object.entries(probedEnvironments[0] ?? {}).filter(
          ([key]) => key.toUpperCase() === "PATH",
        );
        expect(pathEntries).toEqual([["PATH", "C:\\Shell\\Bin;C:\\Windows\\System32"]]);
      }),
  );

  it.effect("loads the PowerShell profile when baseline env cannot resolve node", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile
            ? {
                PATH: "C:\\Profile\\Node;C:\\Windows\\System32",
                FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
                FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
              }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
      );
      const commandAvailable = vi.fn(() => Effect.succeed(false));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Profile\\Node",
          "C:\\Windows\\System32",
          "C:\\Shell\\Bin",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
        FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
      });
      expect(readEnvironment).toHaveBeenNthCalledWith(1, ["PATH"], { loadProfile: false });
      expect(readEnvironment).toHaveBeenNthCalledWith(
        2,
        ["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"],
        {
          loadProfile: true,
        },
      );
      expect(commandAvailable).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("keeps the baseline env when profiled probe still does not resolve node", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile ? { FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm" } : {},
      );
      const commandAvailable = vi.fn(() => Effect.succeed(false));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Windows\\System32",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
      });
      expect(commandAvailable).toHaveBeenCalledTimes(1);
    }),
  );
});

describe("desktop shell environment updates", () => {
  it.each(["win32", "linux", "darwin"] as const)(
    "applies shell updates with %s PATH semantics",
    (platform) => {
      const message = decodeDesktopHostMessage({
        version: 1,
        type: "shellEnvironment",
        discovered: true,
        platform,
        environment: {
          PATH: "C:\\fresh",
          FNM_DIR: null,
          __MISE_DIFF: null,
          SSH_AUTH_SOCK: "/current.sock",
          NODE_OPTIONS: "--bad",
        },
      });
      expect(message.type).toBe("shellEnvironment");
      if (message.type !== "shellEnvironment") throw new Error("Expected shell environment update");
      const env: NodeJS.ProcessEnv = {
        Path: "C:\\stale",
        FNM_DIR: "stale",
        __MISE_DIFF: "stale",
        UNRELATED: "keep",
      };
      applyShellEnvironment(env, message.environment, platform);
      expect(env).toEqual({
        PATH: "C:\\fresh",
        ...(platform === "win32" ? {} : { Path: "C:\\stale" }),
        SSH_AUTH_SOCK: "/current.sock",
        UNRELATED: "keep",
      });
      env.Path = "C:\\stale";
      env.path = "C:\\other";
      applyShellEnvironment(env, { PATH: null, SSH_AUTH_SOCK: null }, platform);
      expect(env).toEqual({
        ...(platform === "win32" ? {} : { Path: "C:\\stale", path: "C:\\other" }),
        UNRELATED: "keep",
      });
    },
  );
});

describe("pathSetupCommand", () => {
  // Undefined where a pasted line could break things: Windows (it would flatten %VAR% entries in
  // the registry PATH), macOS bash (several startup files), other shells, and unsafe paths.
  it.each([
    [
      "/home/theo/.local/bin",
      "/bin/bash",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/home/theo/.local/bin"' >> ~/.bashrc`,
    ],
    [
      "/Users/theo/.local/bin",
      "/usr/bin/fish",
      "linux",
      `mkdir -p ~/.config/fish && printf '\\n%s\\n' 'fish_add_path --append --path $HOME/.local/bin' >> ~/.config/fish/config.fish`,
    ],
    [
      "/opt/t3/bin",
      "/bin/zsh",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/opt/t3/bin"' >> ~/.zshrc`,
    ],
    ["/Users/theo/.local/bin", "/bin/tcsh", "darwin", undefined],
    ["/Users/theo/.local/bin", "/bin/bash", "darwin", undefined],
    ["C:\\Users\\theo\\.local\\bin", "pwsh", "win32", undefined],
    ["/Users/theo/it's here", "/bin/zsh", "darwin", undefined],
    ["/opt/a$PWD/bin", "/bin/zsh", "linux", undefined],
    // Relative: PATH would follow the working directory into any checkout's `bin`.
    ["bin", "/bin/zsh", "linux", undefined],
  ] as const)("%s with %s on %s", (directory, shell, platform, expected) => {
    expect(pathSetupCommand({ directory, home: "/Users/theo", shell, platform })).toBe(expected);
  });

  it("writes the startup file fish and zsh read, under XDG_CONFIG_HOME or ZDOTDIR", () => {
    const setup = { directory: "/opt/t3/bin", home: "/home/theo", shell: "/usr/bin/fish" } as const;
    expect(pathSetup({ ...setup, platform: "linux", configHome: "/home/theo/cfg" })?.file).toBe(
      "/home/theo/cfg/fish/config.fish",
    );
    expect(pathSetup({ ...setup, platform: "linux" })?.file).toBe("~/.config/fish/config.fish");
    // zsh reads .zshrc from ZDOTDIR when it is set.
    expect(
      pathSetup({ ...setup, shell: "/bin/zsh", platform: "darwin", zdotdir: "/Users/theo/.zsh" })
        ?.file,
    ).toBe("/Users/theo/.zsh/.zshrc");
    // A set folder that cannot be written safely means no setup, never the unread default.
    expect(
      pathSetup({ ...setup, shell: "/bin/zsh", platform: "darwin", zdotdir: "/Users/theo/my zsh" }),
    ).toBeUndefined();
    expect(
      pathSetup({ ...setup, platform: "linux", configHome: "/home/theo/my cfg" }),
    ).toBeUndefined();
  });
});

describe("catchSpawnLoopDefect", () => {
  effectIt.effect(
    "normalizes ELOOP and ENOTDIR defects to BadResource PlatformError while rethrowing others",
    () =>
      Effect.gen(function* () {
        const eloopDefect = Object.assign(new Error("spawn ELOOP"), { code: "ELOOP" });
        const enotdirDefect = Object.assign(new Error("spawn ENOTDIR"), { code: "ENOTDIR" });
        const otherDefect = Object.assign(new Error("spawn EISDIR"), { code: "EISDIR" });

        expect(hasErrnoCode(eloopDefect, "ELOOP")).toBe(true);
        expect(hasErrnoCode(eloopDefect, "ENOTDIR")).toBe(false);
        expect(hasErrnoCode(null, "ELOOP")).toBe(false);

        const eloopResult = yield* Effect.die(eloopDefect).pipe(
          catchSpawnLoopDefect("claude"),
          Effect.result,
        );
        expect(Result.isFailure(eloopResult)).toBe(true);
        if (Result.isFailure(eloopResult)) {
          expect(eloopResult.failure).toBeInstanceOf(PlatformError.PlatformError);
          expect(eloopResult.failure.reason).toMatchObject({
            _tag: "BadResource",
            pathOrDescriptor: "claude",
            cause: eloopDefect,
          });
        }

        const enotdirResult = yield* Effect.die(enotdirDefect).pipe(
          catchSpawnLoopDefect("/dev/null/cli"),
          Effect.result,
        );
        expect(Result.isFailure(enotdirResult)).toBe(true);
        if (Result.isFailure(enotdirResult)) {
          expect(enotdirResult.failure).toBeInstanceOf(PlatformError.PlatformError);
          expect(enotdirResult.failure.reason).toMatchObject({
            _tag: "BadResource",
            pathOrDescriptor: "/dev/null/cli",
            cause: enotdirDefect,
          });
        }

        const otherExit = yield* Effect.die(otherDefect).pipe(
          catchSpawnLoopDefect("/tmp"),
          Effect.exit,
        );
        expect(Exit.isFailure(otherExit)).toBe(true);
        if (Exit.isFailure(otherExit)) {
          expect(otherExit.cause.reasons[0]?._tag).toBe("Die");
        }
      }),
  );
});

effectIt.layer(NodeServices.layer)("findBrokenCommandSymlink", (it) => {
  it.effect.skipIf(isWindowsHost)(
    "finds dangling symlinks on PATH and explicit paths with POSIX .., ., and trailing / semantics",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-broken-symlink-" })
            .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
          const binDir = path.join(root, ".local", "bin");
          yield* fs.makeDirectory(binDir, { recursive: true });

          const missingAbsolute = path.join(
            root,
            ".local",
            "share",
            "claude",
            "versions",
            "2.1.358",
          );
          const claudeLink = path.join(binDir, "claude");
          yield* fs.symlink(missingAbsolute, claudeLink);

          const codexLink = path.join(binDir, "codex");
          yield* fs.symlink("../lib/node_modules/@openai/codex/bin/codex.js", codexLink);

          const hopLink = path.join(root, "hop-target");
          const missingLeaf = path.join(root, "leaf-missing");
          const chainedLink = path.join(binDir, "chained");
          yield* fs.symlink(missingLeaf, hopLink);
          yield* fs.symlink(hopLink, chainedLink);

          const realToolsBin = path.join(root, "tools", "v1", "bin");
          const symlinkedBin = path.join(root, "bin");
          yield* fs.makeDirectory(realToolsBin, { recursive: true });
          yield* fs.symlink(realToolsBin, symlinkedBin);
          yield* fs.symlink("../lib/cli.js", path.join(realToolsBin, "rel-cli"));

          const env = { PATH: binDir };

          expect(yield* findBrokenCommandSymlink("claude", { env })).toEqual({
            linkPath: claudeLink,
            targetPath: missingAbsolute,
            reason: "missing_target",
          });
          expect(yield* findBrokenCommandSymlink("codex", { env })).toEqual({
            linkPath: codexLink,
            targetPath: path.join(
              root,
              ".local",
              "lib",
              "node_modules",
              "@openai",
              "codex",
              "bin",
              "codex.js",
            ),
            reason: "missing_target",
          });
          expect(yield* findBrokenCommandSymlink("chained", { env })).toEqual({
            linkPath: chainedLink,
            targetPath: missingLeaf,
            reason: "missing_target",
          });
          expect(
            yield* findBrokenCommandSymlink("rel-cli", { env: { PATH: symlinkedBin } }),
          ).toEqual({
            linkPath: path.join(symlinkedBin, "rel-cli"),
            targetPath: path.join(root, "tools", "v1", "lib", "cli.js"),
            reason: "missing_target",
          });

          // POSIX traversal: `..` after symlink dir follows the symlink before moving up.
          const nestedDeep = path.join(root, "nested", "deep");
          yield* fs.makeDirectory(nestedDeep, { recursive: true });
          yield* fs.writeFileString(path.join(binDir, "existing-file"), "#!/bin/sh\n", {
            mode: 0o755,
          });
          yield* fs.symlink(nestedDeep, path.join(binDir, "sub"));
          const dotdotLink = path.join(binDir, "dotdot-cli");
          yield* fs.symlink("sub/../existing-file", dotdotLink);
          expect(yield* findBrokenCommandSymlink("dotdot-cli", { env })).toEqual({
            linkPath: dotdotLink,
            targetPath: path.join(root, "nested", "existing-file"),
            reason: "missing_target",
          });

          // Missing directory before `..` is not lexically collapsed into an existing sibling.
          const missingParentDotDot = path.join(binDir, "missing-dotdot");
          yield* fs.symlink("missing-dir/../existing-file", missingParentDotDot);
          expect(yield* findBrokenCommandSymlink("missing-dotdot", { env })).toEqual({
            linkPath: missingParentDotDot,
            targetPath: `${binDir}/missing-dir/../existing-file`,
            reason: "missing_target",
          });

          // Regular file before `..`, `/.`, or trailing `/` fails with ENOTDIR and is not collapsed.
          const nonDirDotDot = path.join(binDir, "nondir-dotdot");
          yield* fs.symlink("existing-file/../existing-file", nonDirDotDot);
          expect(yield* findBrokenCommandSymlink("nondir-dotdot", { env })).toEqual({
            linkPath: nonDirDotDot,
            targetPath: `${binDir}/existing-file/../existing-file`,
            reason: "missing_target",
          });
          const nonDirDot = path.join(binDir, "nondir-dot");
          yield* fs.symlink("existing-file/.", nonDirDot);
          expect(yield* findBrokenCommandSymlink("nondir-dot", { env })).toEqual({
            linkPath: nonDirDot,
            targetPath: `${binDir}/existing-file/.`,
            reason: "missing_target",
          });
          const trailingSlashLink = path.join(binDir, "trailing-slash-cli");
          yield* fs.symlink("existing-file/", trailingSlashLink);
          expect(yield* findBrokenCommandSymlink("trailing-slash-cli", { env })).toEqual({
            linkPath: trailingSlashLink,
            targetPath: `${path.join(binDir, "existing-file")}/`,
            reason: "missing_target",
          });

          // Bounded existence check returns "unknown" instead of "missing" when timeout expires.
          expect(
            yield* explicitCommandPathExists(path.join(binDir, "existing-file"), { timeoutMs: 0 }),
          ).toBe("unknown");
          expect(yield* explicitCommandPathExists(path.join(binDir, "existing-file"))).toBe(
            "exists",
          );
          expect(yield* explicitCommandPathExists(path.join(binDir, "absent-file"))).toBe(
            "missing",
          );

          expect(yield* findBrokenCommandSymlink(claudeLink, { env: { PATH: "" } })).toEqual({
            linkPath: claudeLink,
            targetPath: missingAbsolute,
            reason: "missing_target",
          });
        }),
      ),
  );

  it.effect.skipIf(isWindowsHost)(
    "distinguishes cycles from acyclic over-deep directory chains and preserves kernel ELOOP",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-loop-symlink-" })
            .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
          const binDir = path.join(root, "bin");
          yield* fs.makeDirectory(binDir, { recursive: true });

          const loopA = path.join(binDir, "loop-cli");
          const loopB = path.join(binDir, "loop-other");
          yield* fs.symlink(loopB, loopA);
          yield* fs.symlink(loopA, loopB);

          // Directory-component loop: bin/dir-loop-cli -> ../lib/current/tool with current -> current.
          const loopParent = path.join(root, "lib");
          yield* fs.makeDirectory(loopParent, { recursive: true });
          yield* fs.symlink("current", path.join(loopParent, "current"));
          const dirLoopLink = path.join(binDir, "dir-loop-cli");
          yield* fs.symlink("../lib/current/tool", dirLoopLink);

          // Acyclic 64-dir symlink chain ending at a real executable must report too_many_hops, not loop.
          const chain64Dir = path.join(root, "chain-64");
          const real64Dir = path.join(chain64Dir, "real");
          yield* fs.makeDirectory(real64Dir, { recursive: true });
          yield* fs.writeFileString(path.join(real64Dir, "tool"), "#!/bin/sh\n", { mode: 0o755 });
          let nextDir64 = "real";
          for (let index = 64; index >= 1; index--) {
            const hopName = `d-${index}`;
            yield* fs.symlink(nextDir64, path.join(chain64Dir, hopName));
            nextDir64 = hopName;
          }
          const chain64Link = path.join(binDir, "chain64-cli");
          yield* fs.symlink(path.join(chain64Dir, "d-1", "tool"), chain64Link);

          // Kernel-boundary acyclic dir chain + executable symlink: stat(link) hits ELOOP while
          // lstat(next) succeeds (32 dirs on macOS, 40 on Linux). Must preserve too_many_hops.
          const platform = yield* HostProcess.Platform;
          const kernelDirCount = platform === "darwin" ? 32 : 40;
          const boundaryDir = path.join(root, "chain-boundary");
          const realBoundaryDir = path.join(boundaryDir, "real");
          yield* fs.makeDirectory(realBoundaryDir, { recursive: true });
          yield* fs.writeFileString(path.join(realBoundaryDir, "tool"), "#!/bin/sh\n", {
            mode: 0o755,
          });
          let nextBoundaryDir = "real";
          for (let index = kernelDirCount; index >= 1; index--) {
            const hopName = `d-${index}`;
            yield* fs.symlink(nextBoundaryDir, path.join(boundaryDir, hopName));
            nextBoundaryDir = hopName;
          }
          const boundaryNextTarget = path.join(boundaryDir, "d-1", "tool");
          const boundaryLink = path.join(binDir, "boundary-cli");
          yield* fs.symlink(boundaryNextTarget, boundaryLink);

          // Verify kernel boundary precondition: stat(boundaryLink) hits ELOOP, lstat(next) succeeds.
          const boundaryStatCode = yield* Effect.promise(() =>
            NodeFS.promises
              .stat(boundaryLink)
              .then(() => undefined)
              .catch((error: NodeJS.ErrnoException) => error.code),
          );
          expect(boundaryStatCode).toBe("ELOOP");
          const boundaryNextStat = yield* Effect.promise(() =>
            NodeFS.promises.lstat(boundaryNextTarget),
          );
          expect(boundaryNextStat.isFile()).toBe(true);

          // Deep acyclic symlink chain exceeding the traversal hop cap.
          const chainDir = path.join(root, "chain");
          yield* fs.makeDirectory(chainDir, { recursive: true });
          let prev = path.join(chainDir, "missing-leaf");
          for (let index = 49; index >= 1; index--) {
            const hop = path.join(chainDir, `hop-${index}`);
            yield* fs.symlink(prev, hop);
            prev = hop;
          }
          const deepLink = path.join(binDir, "deep-cli");
          yield* fs.symlink(prev, deepLink);

          const realTarget = path.join(root, "real-cli");
          const healthyLink = path.join(binDir, "healthy-cli");
          yield* fs.writeFileString(realTarget, "#!/bin/sh\n", { mode: 0o755 });
          yield* fs.symlink(realTarget, healthyLink);

          const nonExecutableTarget = path.join(root, "non-exec-cli");
          const nonExecutableLink = path.join(binDir, "non-exec-cli");
          yield* fs.writeFileString(nonExecutableTarget, "#!/bin/sh\n", { mode: 0o644 });
          yield* fs.symlink(nonExecutableTarget, nonExecutableLink);

          const env = { PATH: binDir };

          expect(yield* findBrokenCommandSymlink("loop-cli", { env })).toEqual({
            linkPath: loopA,
            targetPath: loopA,
            reason: "loop",
          });
          expect(yield* findBrokenCommandSymlink("dir-loop-cli", { env })).toMatchObject({
            linkPath: dirLoopLink,
            reason: "loop",
          });
          expect(yield* findBrokenCommandSymlink("chain64-cli", { env })).toMatchObject({
            linkPath: chain64Link,
            reason: "too_many_hops",
          });
          expect(
            yield* findBrokenCommandSymlink(path.join(chain64Dir, "d-1", "tool"), {
              env: { PATH: "" },
            }),
          ).toMatchObject({
            linkPath: path.join(chain64Dir, "d-1", "tool"),
            reason: "too_many_hops",
          });
          expect(yield* findBrokenCommandSymlink("boundary-cli", { env })).toMatchObject({
            linkPath: boundaryLink,
            reason: "too_many_hops",
          });
          expect(yield* findBrokenCommandSymlink("deep-cli", { env })).toMatchObject({
            linkPath: deepLink,
            reason: "too_many_hops",
          });
          expect(yield* findBrokenCommandSymlink("healthy-cli", { env })).toBeNull();
          expect(yield* findBrokenCommandSymlink("non-exec-cli", { env })).toBeNull();
        }),
      ),
  );

  it.effect.skipIf(isWindowsHost)(
    "still names the dangling link it found when a later PATH folder never answers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stalled-path-" });
          const staleLink = path.join(root, "stale", "cli");
          const stalledCandidate = path.join(root, "stalled", "cli");
          yield* fs.makeDirectory(path.dirname(staleLink));
          yield* fs.symlink("gone", staleLink);
          const realLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
          let markStalled: (() => void) | undefined;
          const stalled = new Promise<void>((resolve) => {
            markStalled = resolve;
          });
          const lstatSpy = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(((
            target,
            options,
          ) => {
            if (String(target) !== stalledCandidate) {
              return realLstat(target, options as Parameters<typeof realLstat>[1]);
            }
            markStalled?.();
            return new Promise<NodeFS.Stats>(() => undefined);
          }) as typeof NodeFS.promises.lstat);

          try {
            const fiber = yield* findBrokenCommandSymlink("cli", {
              env: { PATH: [staleLink, stalledCandidate].map(path.dirname).join(":") },
              timeoutMs: 1_500,
            }).pipe(Effect.forkChild);
            yield* Effect.promise(() => stalled);
            yield* Effect.yieldNow;
            yield* TestClock.adjust("2 seconds");

            expect(yield* Fiber.join(fiber)).toMatchObject({
              linkPath: staleLink,
              reason: "missing_target",
            });
          } finally {
            lstatSpy.mockRestore();
          }
        }),
      ),
  );

  it.effect.skipIf(isWindowsHost)(
    "stops scheduling segment traversal fs calls immediately after timeout cancellation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-segment-timeout-" })
            .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
          const binDir = path.join(root, "bin");
          const subDir = path.join(binDir, "sub");
          yield* fs.makeDirectory(subDir, { recursive: true });

          // 128 redundant `./` segments do not trigger 128 stat calls once the parent is verified.
          const dotLink = path.join(binDir, "dot-128");
          yield* fs.symlink(`${"./".repeat(128)}missing-target`, dotLink);
          const statSpy = vi.spyOn(NodeFS.promises, "stat");
          try {
            const dotResult = yield* findBrokenCommandSymlink("dot-128", {
              env: { PATH: binDir },
            });
            expect(dotResult).toEqual({
              linkPath: dotLink,
              targetPath: path.join(binDir, "missing-target"),
              reason: "missing_target",
            });
            expect(statSpy).toHaveBeenCalledTimes(1);
          } finally {
            statSpy.mockRestore();
          }

          // Multi-segment traversal (`sub/../` x 64) stalled on segment 1 schedules zero further
          // fs calls once timeout cancellation fires.
          const segLink = path.join(binDir, "seg-128");
          yield* fs.symlink(`${"sub/../".repeat(64)}missing-target`, segLink);

          const realLstat = NodeFS.promises.lstat.bind(NodeFS.promises);
          let markStalledEntered: (() => void) | undefined;
          const stalledEntered = new Promise<void>((resolve) => {
            markStalledEntered = resolve;
          });
          let releaseStalledLstat: ((value: NodeFS.Stats) => void) | undefined;
          let subLstatCalls = 0;
          const lstatSpy = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(((
            target,
            options,
          ) => {
            if (String(target) === subDir) {
              subLstatCalls += 1;
              if (subLstatCalls === 1) {
                markStalledEntered?.();
                return new Promise<NodeFS.Stats>((resolve) => {
                  releaseStalledLstat = resolve;
                });
              }
            }
            return realLstat(target, options as Parameters<typeof realLstat>[1]);
          }) as typeof NodeFS.promises.lstat);
          const readlinkSpy = vi.spyOn(NodeFS.promises, "readlink");
          const realpathSpy = vi.spyOn(NodeFS.promises, "realpath");
          const subStat = yield* Effect.promise(() => realLstat(subDir));

          try {
            const fiber = yield* findBrokenCommandSymlink("seg-128", {
              env: { PATH: binDir },
              timeoutMs: 1_500,
            }).pipe(Effect.forkChild);
            yield* Effect.promise(() => stalledEntered);
            yield* Effect.yieldNow;
            yield* TestClock.adjust("2 seconds");
            const result = yield* Fiber.join(fiber);
            expect(result).toBeNull();

            const lstatCountAtCancel = lstatSpy.mock.calls.length;
            const readlinkCountAtCancel = readlinkSpy.mock.calls.length;
            const realpathCountAtCancel = realpathSpy.mock.calls.length;

            releaseStalledLstat?.(subStat);
            // Flush promise microtasks so any unguarded continuation would run now.
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  queueMicrotask(() => queueMicrotask(resolve));
                }),
            );

            expect(subLstatCalls).toBe(1);
            expect(lstatSpy.mock.calls.length).toBe(lstatCountAtCancel);
            expect(readlinkSpy.mock.calls.length).toBe(readlinkCountAtCancel);
            expect(realpathSpy.mock.calls.length).toBe(realpathCountAtCancel);
          } finally {
            lstatSpy.mockRestore();
            readlinkSpy.mockRestore();
            realpathSpy.mockRestore();
            releaseStalledLstat?.(subStat);
          }
        }),
      ),
  );

  describe.skipIf(isWindowsHost)("with POSIX links", () => {
    // execvp skips a dangling link and a file it may not run but stops at ELOOP, so a link that
    // answers ELOOP is what kept the CLI from starting, whatever follows it.
    it.effect.each([
      { folders: ["working", "stale"], launch: undefined, reason: undefined },
      { folders: ["stale", "working"], launch: undefined, reason: undefined },
      { folders: ["stale"], launch: "ENOENT", reason: "missing_target" },
      { folders: ["stale", "loop"], launch: "ELOOP", reason: "loop" },
      { folders: ["loop", "working"], launch: "ELOOP", reason: "loop" },
      { folders: ["forbidden", "loop"], launch: "ELOOP", reason: "loop" },
      { folders: ["deep", "working"], launch: "ELOOP", reason: "too_many_hops" },
      { folders: ["stale", "deep"], launch: "ELOOP", reason: "too_many_hops" },
    ])("blames the link that stops a launch from PATH $folders", ({ folders, launch, reason }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-path-order-" });
          for (const folder of ["working", "forbidden", "stale", "loop", "deep"]) {
            yield* fs.makeDirectory(path.join(root, folder));
          }
          const script = "#!/bin/sh\n";
          yield* fs.writeFileString(path.join(root, "working", "cli"), script, { mode: 0o755 });
          // Others may run it but its owner may not; root would run any file with an execute bit.
          yield* fs.writeFileString(path.join(root, "forbidden", "cli"), script, {
            mode: process.getuid?.() === 0 ? 0o644 : 0o655,
          });
          yield* fs.symlink("gone", path.join(root, "stale", "cli"));
          yield* fs.symlink("cli", path.join(root, "loop", "cli"));
          // More links than Linux (40) and macOS (32) follow, with nothing at the end.
          for (let index = 1; index <= 44; index++) {
            const name = index === 1 ? "cli" : `d-${index}`;
            yield* fs.symlink(`d-${index + 1}`, path.join(root, "deep", name));
          }
          const env = { PATH: folders.map((folder) => path.join(root, folder)).join(":") };

          const launched = NodeChildProcess.spawnSync("cli", [], { env });
          const found = yield* findBrokenCommandSymlink("cli", { env });

          expect({
            launch: launched.error && "code" in launched.error ? launched.error.code : undefined,
            reason: found?.reason,
          }).toEqual({ launch, reason });
        }),
      ),
    );

    it.effect(
      "preserves kernel ELOOP as too_many_hops when the link walk times out on a stalled chain",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs
              .makeTempDirectoryScoped({ prefix: "t3-eloop-walk-timeout-" })
              .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
            const staleDir = path.join(root, "stale");
            const loopDir = path.join(root, "loop");
            yield* fs.makeDirectory(staleDir);
            yield* fs.makeDirectory(loopDir);
            yield* fs.symlink("gone", path.join(staleDir, "cli"));
            const loopLink = path.join(loopDir, "cli");
            yield* fs.symlink("cli", loopLink);

            const realReadlink = NodeFS.promises.readlink.bind(NodeFS.promises);
            let markReadlinkEntered: (() => void) | undefined;
            const readlinkEntered = new Promise<void>((resolve) => {
              markReadlinkEntered = resolve;
            });
            let releaseReadlink: ((value: string) => void) | undefined;
            const readlinkSpy = vi.spyOn(NodeFS.promises, "readlink").mockImplementation(((
              target,
              options,
            ) => {
              if (String(target) === loopLink) {
                markReadlinkEntered?.();
                return new Promise<string>((resolve) => {
                  releaseReadlink = resolve;
                });
              }
              return realReadlink(target, options as Parameters<typeof realReadlink>[1]);
            }) as typeof NodeFS.promises.readlink);

            try {
              const fiber = yield* findBrokenCommandSymlink("cli", {
                env: { PATH: [staleDir, loopDir].join(":") },
                timeoutMs: 1_500,
              }).pipe(Effect.forkChild);
              yield* Effect.promise(() => readlinkEntered);
              yield* Effect.yieldNow;
              yield* TestClock.adjust("2 seconds");

              expect(yield* Fiber.join(fiber)).toEqual({
                linkPath: loopLink,
                targetPath: loopLink,
                reason: "too_many_hops",
              });

              const callsAtCancel = readlinkSpy.mock.calls.length;
              releaseReadlink?.("cli");
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    queueMicrotask(() => queueMicrotask(resolve));
                  }),
              );
              expect(readlinkSpy.mock.calls.length).toBe(callsAtCancel);
            } finally {
              readlinkSpy.mockRestore();
              releaseReadlink?.("cli");
            }
          }),
        ),
    );
  });

  describe("requireSpawnDirectory", () => {
    it.effect("succeeds for an existing directory and rejects a regular file as BadResource", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-require-cwd-" });
          const filePath = path.join(root, "plain-file");
          yield* fs.writeFileString(filePath, "");

          yield* requireSpawnDirectory(root);

          const fileError = yield* requireSpawnDirectory(filePath).pipe(Effect.flip);
          expect(fileError.reason).toMatchObject({
            _tag: "BadResource",
            module: "FileSystem",
            method: "stat",
            pathOrDescriptor: filePath,
          });
        }),
      ),
    );

    it.effect(
      "preserves the underlying stat cause when the working directory cannot be opened",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-require-cwd-err-" });
            const missingDir = path.join(root, "does-not-exist");

            const missingError = yield* requireSpawnDirectory(missingDir).pipe(Effect.flip);
            expect(missingError.reason).toMatchObject({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: missingDir,
            });
            expect(hasErrnoCode(missingError.reason.cause, "ENOENT")).toBe(true);
          }),
        ),
    );

    it.effect("tells a working directory that is busy from one that is not a folder", () =>
      Effect.gen(function* () {
        const cause = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
        const stat = yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(NodeFS.promises, "stat")),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        stat.mockRejectedValueOnce(cause);

        const error = yield* Effect.flip(requireSpawnDirectory("busy-folder"));

        expect(error.reason).toMatchObject({
          _tag: "Busy",
          pathOrDescriptor: "busy-folder",
          description: "EBUSY: resource busy",
          cause,
        });
      }),
    );

    it.effect.skipIf(isWindowsHost)(
      "preserves ENOTDIR and ELOOP causes when opening the working directory fails",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-require-cwd-posix-" });
            const filePath = path.join(root, "file");
            yield* fs.writeFileString(filePath, "");
            const loopDir = path.join(root, "loop");
            yield* fs.symlink("loop", loopDir);

            const notDirPath = path.join(filePath, "child");
            const notDirError = yield* requireSpawnDirectory(notDirPath).pipe(Effect.flip);
            expect(notDirError.reason).toMatchObject({
              _tag: "BadResource",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: notDirPath,
            });
            expect(hasErrnoCode(notDirError.reason.cause, "ENOTDIR")).toBe(true);

            const loopError = yield* requireSpawnDirectory(loopDir).pipe(Effect.flip);
            expect(loopError.reason).toMatchObject({
              _tag: "BadResource",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: loopDir,
            });
            expect(hasErrnoCode(loopError.reason.cause, "ELOOP")).toBe(true);
          }),
        ),
    );
  });

  describe.runIf(isWindowsHost)("on Windows", () => {
    const link = (target: string, linkPath: string, type: "file" | "dir" | "junction") =>
      Effect.promise(() => NodeFS.promises.symlink(target, linkPath, type));

    const makeRoot = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-windows-links-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      for (const folder of ["bin", "lib"]) yield* fs.makeDirectory(path.join(root, folder));
      return { fs, path, root, tool: path.join(root, "bin", "tool.exe") };
    });

    it.effect("names the missing target a file link points to", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { path, root, tool } = yield* makeRoot;
          yield* link("..\\lib\\gone.exe", tool, "file");

          expect(yield* findBrokenCommandSymlink(tool)).toEqual({
            linkPath: tool,
            targetPath: path.join(root, "lib", "gone.exe"),
            reason: "missing_target",
          });
        }),
      ),
    );

    it.effect("names the folder a dangling junction points to", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { path, root, tool } = yield* makeRoot;
          yield* link(path.join(root, "gone"), path.join(root, "lib", "current"), "junction");
          yield* link("..\\lib\\current\\tool.exe", tool, "file");

          expect(yield* findBrokenCommandSymlink(tool)).toEqual({
            linkPath: tool,
            targetPath: path.join(root, "gone", "tool.exe"),
            reason: "missing_target",
          });
        }),
      ),
    );

    it.effect("reports file links that point at each other as a loop", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { path, root, tool } = yield* makeRoot;
          yield* link("other.exe", tool, "file");
          yield* link("TOOL.exe", path.join(root, "bin", "other.exe"), "file");

          expect(yield* findBrokenCommandSymlink(tool)).toMatchObject({ reason: "loop" });
        }),
      ),
    );

    it.effect("reports a folder link that points at itself as a loop", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { path, root, tool } = yield* makeRoot;
          const current = path.join(root, "lib", "current");
          yield* link("current", current, "dir");
          yield* link("..\\lib\\current\\tool.exe", tool, "file");

          expect(yield* findBrokenCommandSymlink(tool)).toMatchObject({
            linkPath: tool,
            reason: "loop",
          });
          expect(yield* findBrokenCommandSymlink(path.join(current, "tool.exe"))).toMatchObject({
            reason: "loop",
          });
        }),
      ),
    );

    it.effect("does not call a configured path that is simply absent a broken link", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { path, root } = yield* makeRoot;

          expect(yield* findBrokenCommandSymlink(path.join(root, "bin", "absent.exe"))).toBeNull();
        }),
      ),
    );

    it.effect("reports a chain of folder links Windows gives up on as too many hops", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, root, tool } = yield* makeRoot;
          yield* fs.makeDirectory(path.join(root, "lib", "real"));
          yield* fs.writeFileString(path.join(root, "lib", "real", "tool.exe"), "");
          let next = "real";
          for (let index = 64; index >= 1; index--) {
            yield* link(next, path.join(root, "lib", `d-${index}`), "dir");
            next = `d-${index}`;
          }
          yield* link("..\\lib\\d-1\\tool.exe", tool, "file");

          expect(yield* findBrokenCommandSymlink(tool)).toMatchObject({ reason: "too_many_hops" });
        }),
      ),
    );

    it.effect("follows a chain as far as Windows does before calling it too deep", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { path, root, tool } = yield* makeRoot;
          for (let index = 1; index <= 60; index++) {
            const linkPath = index === 1 ? tool : path.join(root, "bin", `d-${index}.exe`);
            yield* link(`d-${index + 1}.exe`, linkPath, "file");
          }

          expect(yield* findBrokenCommandSymlink(tool)).toMatchObject({ reason: "missing_target" });
        }),
      ),
    );

    it.effect("collapses .. before it follows a folder link, as Windows does", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, root, tool } = yield* makeRoot;
          yield* fs.makeDirectory(path.join(root, "lib", "deep"));
          yield* link(path.join(root, "lib", "deep"), path.join(root, "bin", "sub"), "junction");
          yield* fs.writeFileString(path.join(root, "bin", "real.exe"), "");
          yield* link("sub\\..\\real.exe", tool, "file");
          const gone = path.join(root, "bin", "gone-tool.exe");
          yield* link("sub\\..\\gone.exe", gone, "file");

          expect(yield* findBrokenCommandSymlink(tool)).toBeNull();
          expect(yield* findBrokenCommandSymlink(gone)).toMatchObject({
            targetPath: path.join(root, "bin", "gone.exe"),
            reason: "missing_target",
          });
        }),
      ),
    );
  });

  it.effect("uses directory listings on win32 so absent CLIs skip per-extension lstat calls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-win-lstat-budget-" });
        const dirs: Array<string> = [];
        for (let index = 0; index < 40; index++) {
          const dir = path.join(root, `dir-${index}`);
          yield* fs.makeDirectory(dir, { recursive: true });
          dirs.push(dir);
        }
        const lstatSpy = vi.spyOn(NodeFS.promises, "lstat");
        try {
          const result = yield* findBrokenCommandSymlink("absent-cli", {
            env: {
              PATH: dirs.join(";"),
              PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC",
            },
          }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
          expect(result).toBeNull();
          expect(lstatSpy).toHaveBeenCalledTimes(0);
        } finally {
          lstatSpy.mockRestore();
        }
      }),
    ),
  );

  it.effect("returns null for absent commands and empty input on every platform", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const emptyDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-empty-path-" });
        expect(
          yield* findBrokenCommandSymlink("definitely-not-installed", { env: { PATH: emptyDir } }),
        ).toBeNull();
        expect(yield* findBrokenCommandSymlink("   ", { env: { PATH: emptyDir } })).toBeNull();
        expect(isCommandPath("claude", "darwin")).toBe(false);
        expect(isCommandPath("/usr/local/bin/claude", "darwin")).toBe(true);
        expect(isCommandPath("C:\\tools\\claude.exe", "win32")).toBe(true);
      }),
    ),
  );
});
