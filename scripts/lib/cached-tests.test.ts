// @effect-diagnostics nodeBuiltinImport:off - verifies native task caching in isolated subprocesses.
import { describe, expect, it, vi } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeServicesPath from "@effect/platform-node/NodePath";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandResolutionCache, resolveCommandPath } from "@t3tools/shared/shell";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  ARGUMENT_CHARACTERS,
  cachedTestTasks,
  CHANGED_TEST_GROUP_SIZE,
  changedTestRequestEnv,
  changedTestRuntime,
  countTestGroups,
  gitEnvironment,
  gitEnvironmentChanges,
  gitPaths,
  installFingerprint,
  knipReadsUntrackedIgnores,
  matchesTestPath,
  MAX_SERVER_CHAINS,
  readRunSummary,
  relativeTestPath,
  replayableGroups,
  GROUP_TIME_MARKER,
  RETRIED_TEST_MARKER,
  searchPathKey,
  shareTestSlots,
  TEST_FILES_MARKER,
  testGroupTask,
} from "./cached-tests.ts";
import { readsCheckoutGit } from "./run-cached-test-group.ts";
import { ANY_ORDER_FLAG } from "./test-groups.ts";
import { tracedTempDir } from "./vite-task-cache.testkit.ts";

function writeLinuxDurations(serverDir: string, weights: Record<string, number>) {
  const table = Object.fromEntries(
    Object.entries(weights).map(([file, linux]) => [`apps/server/${file}`, { linux }]),
  );
  return NodeFSP.writeFile(
    NodePath.join(serverDir, "src", "testUtils", "shardWeights.json"),
    JSON.stringify(table),
  );
}

describe("cachedTestTasks", () => {
  it.each(["darwin", "linux", "win32"] as const)(
    "runs native process fixtures separately only when required on %s",
    (platform) => {
      const files = [
        "apps/server/src/cli/triage.test.ts",
        "apps/server/src/cli/update.test.ts",
        "apps/server/src/commandRunner/CommandRunner.test.ts",
        "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
        "apps/server/src/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.test.ts",
        "apps/server/src/preview/PortScanner.test.ts",
        "apps/server/src/process/WorkerProcessSpawner.test.ts",
        "apps/server/src/project/ProjectSetupScriptRunner.test.ts",
        "apps/server/src/server.test.ts",
        "packages/provider-core/src/server/threadGitTrace.test.ts",
        "packages/provider-opencode/src/server/OpenCodeServerLedger.test.ts",
        "packages/shared/src/processGroup.test.ts",
        "scripts/release-desktop-workflow.test.ts",
      ];
      const tasks = cachedTestTasks(JSON.stringify({ files, groupSize: 16 }), undefined, platform);
      const runs = tasks["test-cache"]!.dependsOn!.map((key) => tasks[key]!);

      expect(runs.filter(({ cache }) => cache === false)).toHaveLength(
        platform === "darwin" ? 12 : platform === "linux" ? 1 : 0,
      );
      for (const file of files) {
        const run = runs.find(({ command }) => command.includes(NodePath.basename(file)));
        expect(run, file).toBeDefined();
        expect(run?.cache === false).toBe(
          (platform === "darwin" && !file.endsWith("update.test.ts")) ||
            (platform === "linux" && file.endsWith("processGroup.test.ts")),
        );
      }
    },
  );

  it("matches Git and shard selections to the same package, file and cache exception", () => {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const project = NodePath.join(root, "apps", "server");
    const file = NodePath.join(project, "src", "worker.test.ts");
    const gitFile = "apps/server/src/worker.test.ts";
    const shardFile = relativeTestPath(root, file);
    const filter = relativeTestPath(root, project);
    expect(shardFile).toBe(gitFile);
    expect(matchesTestPath(gitFile, [filter])).toBe(true);
    expect(matchesTestPath(shardFile, [filter])).toBe(true);
    const tasks = cachedTestTasks(
      JSON.stringify({
        files: [gitFile, shardFile],
        groupSize: 1,
        uncached: [relativeTestPath(root, file)],
      }),
      root,
      "linux",
    );
    const fileTasks = Object.entries(tasks).filter(([name]) => name !== "test-cache");
    expect(fileTasks).toHaveLength(1);
    expect(fileTasks[0]![1]).toMatchObject({
      cache: false,
      cwd: "apps/server",
      command: expect.stringContaining(
        "node '../../scripts/lib/run-cached-test-group.ts' './src/worker.test.ts' --",
      ),
    });
  });

  it("selects every test for a checkout-root path", () => {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    for (const path of [".", root]) {
      expect(
        matchesTestPath("apps/server/src/auth/utils.test.ts", [
          NodePath.relative(root, NodePath.resolve(root, path)),
        ]),
      ).toBe(true);
    }
    expect(matchesTestPath("apps/server/src/auth/utils.test.ts", ["apps/server"])).toBe(true);
    expect(matchesTestPath("apps/server-other/a.test.ts", ["apps/server"])).toBe(false);
  });
  it("names a listed file whose name is not UTF-8 rather than leaving it out", () => {
    const bom = String.fromCodePoint(0xfeff);
    expect(gitPaths(Buffer.from(`${bom}a.test.ts\0研究.test.ts\0`))).toEqual([
      `${bom}a.test.ts`,
      "研究.test.ts",
      "",
    ]);
    const listing = Buffer.concat([Buffer.from("�.test.ts\0"), Buffer.from([0x61, 0xff])]);
    expect(() => gitPaths(listing)).toThrow(/not UTF-8, so rename it: a�$/);
  });
  it("keeps groups and their tasks stable when a test is inserted or removed", () => {
    const files = Array.from(
      { length: 80 },
      (_, index) => `src/${String(index * 2).padStart(3, "0")}.test.ts`,
    );
    for (const groupSize of [1, CHANGED_TEST_GROUP_SIZE, 8]) {
      const first = cachedTestTasks(JSON.stringify({ files, groupSize }), undefined, "linux");
      const largest = Math.max(
        ...Object.entries(first)
          .filter(([key]) => key !== "test-cache")
          .map(([, task]) => task.command.match(/'\.\/src\/[0-9]+\.test\.ts'/g)!.length),
      );
      expect(largest).toBeLessThanOrEqual(2 * groupSize);
      const second = cachedTestTasks(
        JSON.stringify({ files: [...files, "src/001.test.ts"], groupSize }),
        undefined,
        "linux",
      );
      const removed = Object.keys(first).filter((key) => !(key in second));
      const added = Object.keys(second).filter((key) => !(key in first));
      expect(removed.length).toBeLessThanOrEqual(groupSize === 1 ? 0 : 2);
      expect(added.length).toBeLessThanOrEqual(groupSize === 1 ? 1 : 3);
      for (const key of Object.keys(first).filter((key) => key !== "test-cache" && key in second))
        expect(second[key]).toEqual(first[key]);
    }
    // So check:changed's groups, bounded above, hold at most 8 files.
    expect(2 * CHANGED_TEST_GROUP_SIZE).toBeLessThanOrEqual(8);
  });

  it("keeps shell metacharacters in filenames out of the command", () => {
    const tasks = cachedTestTasks(
      JSON.stringify({ files: ["src/a'$(touch injected).test.ts"], groupSize: 1 }),
      undefined,
      "linux",
    );
    const task = Object.entries(tasks).find(([key]) => key !== "test-cache")![1];
    expect(task.command).toContain(
      "node 'scripts/lib/run-cached-test-group.ts' './src/a'\"'\"'$(touch injected).test.ts' --",
    );
  });

  it("rejects paths outside the checkout, empty groups, and unsafe run ids", () => {
    for (const request of [
      { files: ["../elsewhere.test.ts"], groupSize: 1 },
      { files: ["/absolute.test.ts"], groupSize: 1 },
      { files: ["src/a.test.ts"], groupSize: 0 },
      { files: ["fixture\\..\\example.test.ts"], groupSize: 1 },
      { run: "r; touch injected", files: ["src/a.test.ts"], groupSize: 1 },
    ]) {
      expect(() => cachedTestTasks(JSON.stringify(request), undefined, "linux")).toThrow();
    }
    expect(() =>
      cachedTestTasks(
        JSON.stringify({ files: ["a\\b.test.ts"], groupSize: 1 }),
        undefined,
        "linux",
      ),
    ).toThrow("so rename it: a\\b.test.ts");
  });

  it("accepts spec files discovered by Vitest", () => {
    const tasks = cachedTestTasks(
      JSON.stringify({ files: ["src/example.spec.ts"], groupSize: 1 }),
      undefined,
      "linux",
    );
    expect(
      Object.values(tasks).some((task) =>
        task.command.endsWith(
          "node 'scripts/lib/run-cached-test-group.ts' './src/example.spec.ts' --",
        ),
      ),
    ).toBe(true);
  });

  it("keeps each command's file list within the command line limit", () => {
    const directory = "d".repeat(240);
    const files = Array.from(
      { length: 40 },
      (_, index) => `src/${directory}/${directory}/${directory}/${directory}/${index}.test.ts`,
    );
    const tasks = Object.entries(
      cachedTestTasks(JSON.stringify({ files, groupSize: 1000 }), undefined, "linux"),
    );
    const commands = tasks.filter(([key]) => key !== "test-cache").map(([, task]) => task.command);
    expect(commands.length).toBeGreaterThan(1);
    const listed = commands.map((command) => command.match(/'\.\/[^']*'/g) ?? []);
    for (const arguments_ of listed) {
      expect(arguments_.join(" ").length).toBeLessThanOrEqual(ARGUMENT_CHARACTERS);
    }
    expect(listed.flat()).toHaveLength(files.length);
  });

  it("runs a package's files with the enclosing package's test script", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-owner-"));
    try {
      const module = NodePath.join(root, "apps/mobile/modules/x");
      await NodeFSP.mkdir(module, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(root, "apps/mobile/package.json"),
        JSON.stringify({ scripts: { test: "vp test run --project unit" } }),
      );
      await NodeFSP.writeFile(NodePath.join(module, "package.json"), "{}");
      const tasks = cachedTestTasks(
        JSON.stringify({ files: ["apps/mobile/modules/x/src/a.test.ts"], groupSize: 1 }),
        root,
        "linux",
      );
      expect(Object.values(tasks).find((task) => task.cwd)).toMatchObject({
        cwd: "apps/mobile",
        command: expect.stringContaining(
          "node '../../scripts/lib/run-cached-test-group.ts' './modules/x/src/a.test.ts' -- --project unit",
        ),
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    "vp test run choice",
    "vp test run -t smoke",
    "vp test run --testNamePattern=smoke",
    "vp test run --project unit || true",
  ])(
    "refuses a package test script that can pass a test check:changed never ran: %s",
    async (test) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-script-"));
      try {
        await NodeFSP.mkdir(NodePath.join(root, "pkg"));
        await NodeFSP.writeFile(
          NodePath.join(root, "pkg/package.json"),
          JSON.stringify({ scripts: { test } }),
        );
        const files = ["pkg/a.test.ts"];
        expect(
          Object.keys(cachedTestTasks(JSON.stringify({ files, groupSize: 1 }), root, "linux")),
        ).toHaveLength(2);
        const request = NodePath.join(root, "request.json");
        await NodeFSP.writeFile(request, JSON.stringify({ files, groupSize: 1 }));
        vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
        expect(() => cachedTestTasks(undefined, root, "linux")).toThrow(
          `Unsupported test command in ${NodePath.join(root, "pkg")}: ${test}`,
        );
      } finally {
        vi.unstubAllEnvs();
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("writes search path entries inside the checkout relative to it", () => {
    const [one, two] = [NodePath.resolve("/missing/one"), NodePath.resolve("/missing/two")];
    const searchPath = (root: string, ...entries: Array<string>) =>
      searchPathKey(entries.map((entry) => root + entry).join(NodePath.delimiter), root);
    const { sep } = NodePath;
    expect(searchPath(one, "", `${sep}bin`)).toBe(searchPath(two, "", `${sep}bin`));
    expect(searchPath(one, `${sep}x${sep}..${sep}bin`)).not.toBe(searchPath(one, `${sep}bin`));
    expect(searchPath(one, `${sep}bin${sep}`)).not.toBe(searchPath(one, `${sep}bin`));
    expect(searchPath(one, "")).not.toBe(searchPathKey("<checkout>", one));
    const elsewhere = NodePath.resolve(sep, "bin");
    expect(searchPathKey(elsewhere, one)).toBe(searchPathKey(elsewhere, two));
    // Both `link` and the folder above may lead out of a checkout, and a longer name is a folder beside it.
    for (const outside of [`${sep}link${sep}..${sep}bin`, `${sep}..${sep}bin`, `s${sep}bin`])
      expect(searchPath(one, outside), outside).not.toBe(searchPath(two, outside));
    for (const outside of ["bin", "..", `..${sep}bin`, `link${sep}..${sep}bin`])
      expect(searchPathKey(outside, one), outside).not.toBe(searchPathKey(outside, two));
  });

  describe("on Windows", () => {
    // A reader drops the space at the end of the last one, which leads it out of that checkout.
    const roots = ["C:\\repo", "D:\\work\\repo", "C:\\my work\\repo", "C:\\repo "] as const;
    const idOf = (entry: string, root: string) => searchPathKey(entry, root, NodePath.win32);
    const drives = ["C:", "c:", "D:"];
    const separators = ["", "\\", "/", "\\\\", "///", "\\\\\\", "\\\\host\\", "//host/"];
    const folders = ["", "\\repo", "\\REPO", "\\repository", "repo"];
    const below = [
      "",
      "\\",
      "\\x\\bin",
      "\\y\\bin",
      "/x/bin",
      "\\x\\..\\bin",
      "\\..",
      "\\..\\bin",
      "\\..\\repo",
      "\\repo",
    ];
    const entries = new Set(
      [...drives, ...separators]
        .flatMap((start) => folders.map((folder) => start + folder))
        .concat(roots)
        .flatMap((folder) => below.map((names) => folder + names))
        .flatMap((entry) => ["", " ", '"'].map((first) => first + entry))
        .flatMap((entry) => ["", "\\", " ", "\t", '"', '" '].map((last) => entry + last)),
    );

    it("tells every two search path entries apart, whatever drive a test runs on", () => {
      for (const root of roots)
        expect(new Set([...entries].map((entry) => idOf(entry, root))).size).toBe(entries.size);
    });

    it("shares an entry inside the checkout and one that names its drive between checkouts", () => {
      const [one, two, spaced] = roots;
      for (const other of [two, spaced])
        expect(idOf(`${one}\\bin`, one)).toBe(idOf(`${other}\\bin`, other));
      for (const entry of ["C:\\tools", "C:/tools", ""])
        expect(idOf(entry, one), entry).toBe(idOf(entry, two));
      // Windows takes no path past 260 characters, so a program here can be found in the shorter one only.
      const long = `\\${"x".repeat(245)}`;
      for (const uncertain of [long, "\\bin ", "\\my \\bin"])
        expect(idOf(one + uncertain, one), uncertain).not.toBe(idOf(two + uncertain, two));
      // PowerShell skips the second folder in the first checkout only.
      for (const again of [`${one.toLowerCase()}\\bin`, `${one}\\bin `])
        expect(idOf(`${one}\\bin;${again}`, one), again).not.toBe(
          idOf(`${two}\\bin;${again}`, two),
        );
    });

    effectIt.effect(
      "shares an entry between checkouts only where a command finds the same file",
      () =>
        Effect.gen(function* () {
          const found = new Map<string, Array<{ root: string; entry: string; folder: string }>>();
          for (const root of roots)
            for (const entry of entries) {
              const tool = yield* resolveCommandPath("tool", {
                cwd: `${root}\\apps`,
                env: { PATH: entry, PATHEXT: ".EXE" },
              });
              const folder = tool === null ? "none" : NodePath.win32.dirname(tool);
              const id = idOf(entry, root);
              found.set(id, [...(found.get(id) ?? []), { root, entry, folder }]);
            }
          const isSamePlace = (places: ReadonlyArray<{ root: string; folder: string }>) =>
            new Set(places.map(({ folder }) => folder)).size === 1 ||
            (places.every(({ root, folder }) => `${folder}\\`.startsWith(`${root}\\`)) &&
              new Set(places.map(({ root, folder }) => folder.slice(root.length))).size === 1);
          const shared = [...found.values()].filter((places) => places.length > 1);
          expect(shared.length).toBeGreaterThan(0);
          expect(shared.filter((places) => !isSamePlace(places))).toEqual([]);
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(CommandResolutionCache, new Map()),
          Effect.provide(
            Layer.merge(
              NodeServicesPath.layerWin32,
              // A program is in every folder, which has no time of change, so no list of it is kept.
              FileSystem.layerNoop({
                stat: (file) =>
                  Effect.succeed({
                    type: file.endsWith(".EXE") ? "File" : "Directory",
                    mtime: Option.none(),
                  } as FileSystem.File.Info),
              }),
            ),
          ),
        ),
    );
  });

  it("fingerprints the installed lockfile and manifest without the prune timestamp", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-install-"));
    const modules = NodePath.join(root, "node_modules");
    const manifest = NodePath.join(modules, ".modules.yaml");
    const lock = NodePath.join(modules, ".pnpm", "lock.yaml");
    try {
      await NodeFSP.mkdir(NodePath.dirname(lock), { recursive: true });
      await NodeFSP.writeFile(lock, "lockfileVersion: '9.0'");
      await NodeFSP.writeFile(manifest, JSON.stringify({ layoutVersion: 5, prunedAt: "first" }));
      const first = installFingerprint(root);
      await NodeFSP.writeFile(manifest, JSON.stringify({ layoutVersion: 5, prunedAt: "second" }));
      expect(installFingerprint(root)).toBe(first);

      await NodeFSP.writeFile(manifest, JSON.stringify({ layoutVersion: 6, prunedAt: "second" }));
      const changed = installFingerprint(root);
      expect(changed).not.toBe(first);
      await NodeFSP.writeFile(lock, "lockfileVersion: '10.0'");
      expect(installFingerprint(root)).not.toBe(changed);

      await NodeFSP.writeFile(manifest, "layoutVersion: 5");
      const yaml = installFingerprint(root);
      await NodeFSP.writeFile(manifest, "layoutVersion: 6");
      expect(installFingerprint(root)).not.toBe(yaml);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid === undefined)(
    "keys the test runtime on the user, its umask and its git",
    () => {
      using getuid = vi.spyOn(process, "getuid").mockReturnValue(0);
      using umask = vi.spyOn(process, "umask").mockReturnValue(0o022);
      const keys = new Set([changedTestRuntime("linux", "x64", {}, null)]);
      getuid.mockReturnValue(1000);
      keys.add(changedTestRuntime("linux", "x64", {}, null));
      umask.mockReturnValue(0o077);
      keys.add(changedTestRuntime("linux", "x64", {}, null));
      const git = {
        version: "git version 2.43.0",
        config: "",
        defaults: { ignore: null, attributes: null },
      };
      keys.add(changedTestRuntime("linux", "x64", {}, git));
      expect(keys.size).toBe(4);
    },
  );

  it("keys the Git files tests read, not the user's Git config they run without", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-git-"));
    try {
      const elsewhere = NodePath.join(home, "elsewhere");
      const env = {
        ...process.env,
        HOME: home,
        GIT_CONFIG_GLOBAL: elsewhere,
        XDG_CONFIG_HOME: home,
      };
      const before = gitEnvironment(env);
      await NodeFSP.writeFile(
        NodePath.join(home, ".gitconfig"),
        "[core]\n\thooksPath = ~/hooks\n[commit]\n\tgpgSign = true\n",
      );
      await NodeFSP.writeFile(elsewhere, "[user]\n\tname = Other\n");
      await NodeFSP.mkdir(NodePath.join(home, "git"));
      await NodeFSP.writeFile(NodePath.join(home, "git", "config"), "[user]\n\tname = Other\n");
      await NodeFSP.writeFile(NodePath.join(home, "git", "ignore"), "*.log\n");
      expect(gitEnvironmentChanges(before, gitEnvironment(env))).toEqual([]);
      // Git reads these by default even without a global config.
      const defaults = NodePath.join(home, ".config", "git");
      await NodeFSP.mkdir(defaults, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(defaults, "ignore"), "*.log\n");
      const ignored = gitEnvironment(env);
      expect(gitEnvironmentChanges(before, ignored)).toEqual(["~/.config/git/ignore"]);
      await NodeFSP.writeFile(NodePath.join(defaults, "attributes"), "* text=auto\n");
      expect(gitEnvironmentChanges(ignored, gitEnvironment(env))).toEqual([
        "~/.config/git/attributes",
      ]);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(isWindowsHost)(
    "keys the whole system Git config by its bytes, not as UTF-8 reads them",
    async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-git-bytes-"));
      try {
        // A git whose system config, past spawnSync's 1 MiB default, ends in a byte that is not UTF-8.
        const key = async (byte: number) => {
          const bin = NodePath.join(root, String(byte));
          await NodeFSP.mkdir(bin);
          const config = NodePath.join(bin, "config");
          const value = `/${"x".repeat(2 * 1024 * 1024)}`;
          await NodeFSP.writeFile(
            config,
            Buffer.concat([
              Buffer.from(`system\0core.excludesfile\n${value}`),
              Buffer.from([byte, 0]),
            ]),
          );
          await NodeFSP.writeFile(
            NodePath.join(bin, "git"),
            `#!/bin/sh\n[ "$1" = version ] && echo "git version 2.43.0" || exec /bin/cat "\${0%/*}/config"\n`,
            { mode: 0o755 },
          );
          // Relative to the temp folder the probe runs Git in, so a `:` in its path cannot split PATH.
          const PATH = NodePath.relative(NodeOS.tmpdir(), bin);
          return gitEnvironment({ ...process.env, HOME: root, PATH });
        };
        expect(gitEnvironmentChanges(await key(0x80), await key(0x81))).toEqual([
          "Git's system config",
        ]);
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("detects a changed Git probe even when the version labels match", () => {
    const before = {
      version: "git version 2.50.1",
      config: "first",
      defaults: { ignore: null, attributes: null },
    };
    const after = { ...before, version: "2.50.1" };
    expect(changedTestRuntime("darwin", "arm64", {}, before)).not.toBe(
      changedTestRuntime("darwin", "arm64", {}, after),
    );
    expect(gitEnvironmentChanges(before, after)).toEqual(["Git's version output"]);
    expect(gitEnvironmentChanges(before, { ...after, config: "second" })).toEqual([
      "Git's version output",
      "Git's system config",
    ]);
    expect(gitEnvironmentChanges(null, null)).toEqual([]);
  });

  it.skipIf(isWindowsHost)("names the git that an update replaced", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-git-version-"));
    try {
      const probe = async (version: string) => {
        const bin = NodePath.join(root, version);
        await NodeFSP.mkdir(bin, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(bin, "git"),
          `#!/bin/sh\n[ "$1" = version ] && echo "git version ${version}" || printf 'system\\0init.defaultbranch\\nmain\\0'\n`,
          { mode: 0o755 },
        );
        const PATH = NodePath.relative(NodeOS.tmpdir(), bin);
        return gitEnvironment({ ...process.env, HOME: root, PATH });
      };
      const old = await probe("2.39.5");
      expect(gitEnvironmentChanges(old, await probe("2.39.5"))).toEqual([]);
      expect(gitEnvironmentChanges(old, await probe("2.50.1"))).toEqual([
        "git, which changed from 2.39.5 to 2.50.1",
      ]);
      expect(gitEnvironmentChanges(old, null)).toEqual([
        "git, which changed from 2.39.5 to no git",
      ]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("uses the requested workers, passes excluded files and chains only pending server tasks", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-request-"));
    try {
      const request = NodePath.join(directory, "request.json");
      const files = [
        "apps/server/a.test.ts",
        "apps/server/b.test.ts",
        "apps/server/c.test.ts",
        "apps/server/d.test.ts",
        "apps/web/a.test.ts",
        "apps/web/b.test.ts",
      ];
      const raw = { files, groupSize: 1 };
      const keys = cachedTestTasks(JSON.stringify(raw), undefined, "linux")["test-cache"]!
        .dependsOn!;
      const [first, completed, third, fourth, ...nonServer] = keys as [
        string,
        string,
        string,
        string,
        ...Array<string>,
      ];
      await NodeFSP.writeFile(request, JSON.stringify({ ...raw, completed: [completed] }));
      const env = changedTestRequestEnv(
        request,
        "runtime",
        3,
        NodePath.join(directory, "cache"),
        "state",
        "head",
      );
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", env.T3_CHECK_CHANGED_TEST_REQUEST);

      const tasks = cachedTestTasks(undefined, undefined, "linux");
      expect(env.T3CODE_TEST_MAX_WORKERS).toBe("3");
      expect(tasks["test-cache"]!.dependsOn).toEqual([first, third, fourth, ...nonServer]);
      expect(tasks[completed]).toBeUndefined();
      expect(tasks[first]!.dependsOn).toBeUndefined();
      expect(tasks[third]!.dependsOn).toEqual([first]);
      expect(tasks[fourth]!.dependsOn).toEqual([third]);
      for (const key of nonServer) expect(tasks[key]!.dependsOn).toBeUndefined();
      for (const key of tasks["test-cache"]!.dependsOn!) {
        const task = tasks[key]!;
        expect(task.command).not.toContain("--maxWorkers");
        // `vp test run --passWithNoTests` runs the files a package's config leaves out as passed.
        expect(task.command).toContain("run-cached-test-group.ts' --allow-excluded './");
        expect(task.command).toContain(" --passWithNoTests");
        expect(task.cache && task.cache.untrackedEnv).toEqual([
          "T3CODE_TEST_MAX_WORKERS",
          "T3_CI_WINDOWS_RECEIPT",
          "T3_CI_WINDOWS_OUTLIERS",
          "T3_CI_WINDOWS_JOB_START",
          "TMP",
          "TEMP",
          "TMPDIR",
        ]);
        for (const name of ["T3CODE_TEST_MAX_WORKERS", "TMP", "TEMP", "TMPDIR"]) {
          expect(task.cache && task.cache.env).not.toContain(name);
        }
        const trackedEnv = task.cache ? task.cache.env : [];
        // Vite+ drops an excluded name from untrackedEnv too, so the test would never receive it.
        const withheld = trackedEnv.filter((name) => name.startsWith("!")).map((n) => n.slice(1));
        for (const name of (task.cache && task.cache.untrackedEnv) || []) {
          expect(withheld.filter((pattern) => NodePath.matchesGlob(name, pattern))).toEqual([]);
        }
        expect(trackedEnv).toContain("PSModulePath");
        expect(trackedEnv.filter((name) => !name.startsWith("!") && name.includes("*"))).toEqual(
          [],
        );
        for (const excluded of [
          "!VP_RUN",
          "!VP_PATH_INJECTED_TOOLS",
          "!VP_CLI_BIN",
          "!VP_RAW_SUBCOMMAND",
          "!VP_USER_AGENT",
          "!VP_PACKAGE_NAME",
          "!VP_RUN_IPC_NAME",
          "!VP_RUN_NODE_CLIENT_PATH",
          "!VP_RUN_CONCURRENCY_LIMIT",
          "!VP_TOOL_RECURSION",
          "!VP_SHIM_TOOL",
          "!VP_EMIT_MILESTONES",
          "!VP_RESOLVING_CONFIG_METADATA",
        ]) {
          expect(trackedEnv).toContain(excluded);
        }
      }
      const ci = cachedTestTasks(JSON.stringify(raw), undefined, "linux");
      for (const key of keys) {
        expect(ci[key]!.dependsOn).toBeUndefined();
        expect(ci[key]!.command).not.toContain("--allow-excluded");
        expect(ci[key]!.cache && ci[key]!.cache.untrackedEnv).toEqual(["PSModulePath"]);
      }
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("runs a file in random order alone, after its group, under a key of its own", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-order-"));
    try {
      const request = NodePath.join(directory, "request.json");
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
      const tasksOf = async (fields: object) => {
        const raw = JSON.stringify({
          files: ["a", "b", "c", "d", "e"].flatMap((name) => [
            `apps/server/${name}.test.ts`,
            `apps/web/${name}.test.ts`,
          ]),
          groupSize: 2,
          serverChains: 1,
          uncached: ["apps/web/c.test.ts"],
          ...fields,
        });
        await NodeFSP.writeFile(request, raw);
        const tasks = cachedTestTasks(undefined, undefined, "linux");
        // The check reads which tasks a request has before it runs them.
        vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", undefined);
        const named = Object.keys(cachedTestTasks(raw, undefined, "linux"));
        vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
        if (!("completed" in fields)) expect(named).toEqual(Object.keys(tasks));
        return tasks;
      };
      const inFileOrder = await tasksOf({});
      const anyOrder = ["apps/server/b.test.ts", "apps/web/a.test.ts", "apps/web/c.test.ts"];
      const tasks = await tasksOf({ anyOrder });

      const names = tasks["test-cache"]!.dependsOn!;
      const added = names.filter((name) => inFileOrder[name] === undefined);
      const files = (name: string) => tasks[name]!.command.match(/(?<='\.\/)[^']+(?=')/g)!;
      expect(added.map((name) => [tasks[name]!.cwd, files(name)])).toEqual([
        ["apps/server", ["b.test.ts"]],
        ["apps/web", ["a.test.ts"]],
        ["apps/web", ["c.test.ts"]],
      ]);
      for (const name of added) {
        const group = names.find(
          (other) =>
            !added.includes(other) &&
            tasks[other]!.cwd === tasks[name]!.cwd &&
            files(other).includes(files(name)[0]!),
        )!;
        expect(tasks[name]!.dependsOn).toEqual([group]);
        expect(tasks[name]!.command).toContain(" --allow-excluded --any-order './");
        expect(tasks[name]!.cache).toEqual(tasks[group]!.cache);
      }

      // The groups themselves stay as they are, so a pass in file order is reused. In apps/server the
      // next group waits for the extra run too.
      for (const name of names.filter((task) => !added.includes(task))) {
        const { dependsOn: _, ...task } = tasks[name]!;
        const { dependsOn: __, ...before } = inFileOrder[name]!;
        expect(task).toEqual(before);
      }
      const server = names.filter((name) => tasks[name]!.cwd === "apps/server");
      expect(server.map((name) => tasks[name]!.dependsOn)).toEqual([
        undefined,
        [server[0]],
        [server[1]],
      ]);

      // A group that failed is left out of the next pass, which still runs its file in random order.
      const [serverGroup, extra, last] = server as [string, string, string];
      const next = await tasksOf({ anyOrder, completed: [serverGroup] });
      expect(next[serverGroup]).toBeUndefined();
      expect(next[extra]!.dependsOn).toBeUndefined();
      expect(next[last]!.dependsOn).toEqual([extra]);
      const after = await tasksOf({ anyOrder, completed: [extra] });
      expect(after[extra]).toBeUndefined();
      expect(after[last]!.dependsOn).toEqual([serverGroup]);

      // Outside apps/server the other groups wait for the direct one, not for its run in random order.
      const direct = await tasksOf({ anyOrder, priority: ["apps/web/a.test.ts"] });
      const web = names.filter((name) => tasks[name]!.cwd === "apps/web");
      const first = web.find((name) => files(name).includes("a.test.ts"))!;
      for (const name of web) {
        const waitsFor = added.includes(name) ? tasks[name]!.dependsOn : [first];
        expect(direct[name]!.dependsOn).toEqual(name === first ? undefined : waitsFor);
      }

      await expect(tasksOf({ anyOrder: [1] })).rejects.toThrow("Invalid random-order test files");
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("does not add tasks without an explicit request", () => {
    expect(cachedTestTasks(undefined, undefined, "linux")).toEqual({});
  });

  it("reads only the task summary of the given run", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const write = async (version: string, run: string) => {
      const file = NodePath.join(directory, version, "last-summary.json");
      await NodeFSP.mkdir(NodePath.dirname(file));
      const tasks = cachedTestTasks(JSON.stringify({ run, files: ["a.test.ts"], groupSize: 1 }));
      await NodeFSP.writeFile(
        file,
        JSON.stringify({
          tasks: Object.entries(tasks).map(([task_name, task]) => ({
            task_name,
            command: task.command,
            result: {},
          })),
        }),
      );
    };
    try {
      expect(readRunSummary(NodePath.join(directory, "missing"), "own")).toBeUndefined();
      await NodeFSP.writeFile(NodePath.join(directory, "file"), "");
      expect(readRunSummary(NodePath.join(directory, "file"), "own")).toBeUndefined();
      await write("v18", "other");
      expect(readRunSummary(directory, "own")).toBeUndefined();
      await write("v19", "own");
      await NodeFSP.mkdir(NodePath.join(directory, "corrupt"));
      await NodeFSP.writeFile(NodePath.join(directory, "corrupt", "last-summary.json"), "{");
      expect(readRunSummary(directory, "own")?.tasks).toHaveLength(3);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("caps server test chains between 1 and MAX_SERVER_CHAINS by slot budget", () => {
    expect(MAX_SERVER_CHAINS).toBe(4);
    expect(
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 12].map(
        (slots) => shareTestSlots(slots, { server: 9, other: 0 }).serverChains,
      ),
    ).toEqual([1, 1, 2, 3, 2, 2, 3, 3, 4, 4]);
  });

  // An agent's cgroup grants two or three slots, where one group at a time took over three hours.
  it("runs two test groups or more at once on two slots or more, within the slots", () => {
    const share = (slots: number, server: number, other: number) => {
      const { groupsAtOnce, workers } = shareTestSlots(slots, { server, other });
      return [groupsAtOnce, workers];
    };
    const slots = [1, 2, 3, 4, 6, 9];
    expect(slots.map((count) => share(count, 0, 9))).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [2, 2],
      [2, 3],
      [3, 3],
    ]);
    expect(slots.map((count) => share(count, 9, 9))).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [2, 2],
      [3, 2],
      [4, 2],
    ]);
    // Only the server chains can run at once here, and one group alone keeps every worker.
    expect(share(2, 9, 0)).toEqual([2, 1]);
    expect(share(3, 9, 0)).toEqual([3, 1]);
    expect(share(3, 1, 0)).toEqual([1, 3]);
    expect(share(6, 0, 1)).toEqual([1, 6]);
  });

  it("splits apps/server groups across K independent serial chains without changing commands", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-chains-"));
    try {
      const request = NodePath.join(directory, "request.json");
      const files = Array.from({ length: 8 }, (_, index) => `apps/server/s${index}.test.ts`);
      const loadFor = async (serverChains: unknown, completed?: Array<string>) => {
        await NodeFSP.writeFile(
          request,
          JSON.stringify({
            files,
            groupSize: 1,
            ...(serverChains !== undefined ? { serverChains } : {}),
            ...(completed ? { completed } : {}),
          }),
        );
        vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
        return cachedTestTasks(undefined, undefined, "linux");
      };

      const single = await loadFor(1);
      const keys = single["test-cache"]!.dependsOn!;
      expect(keys).toHaveLength(8);

      for (const chains of [1, 2, 3, 4]) {
        const tasks = await loadFor(chains);
        const taskKeys = tasks["test-cache"]!.dependsOn!;
        expect(taskKeys).toEqual(keys);

        // Commands and cache definitions stay identical across chain counts so Vite+ cache keys do not shift.
        for (const key of taskKeys) {
          expect(tasks[key]!.command).toBe(single[key]!.command);
          expect(tasks[key]!.cache).toEqual(single[key]!.cache);
        }

        // Partition into independent strictly serial chains: `chains` roots, every predecessor used at most once.
        const roots = taskKeys.filter((key) => tasks[key]!.dependsOn === undefined);
        expect(roots).toHaveLength(chains);
        const seenPredecessors = new Set<string>();
        for (const key of taskKeys) {
          const deps = tasks[key]!.dependsOn;
          if (!deps) continue;
          expect(deps).toHaveLength(1);
          expect(seenPredecessors.has(deps[0]!)).toBe(false);
          seenPredecessors.add(deps[0]!);
        }
        // Trace each root forward to confirm every task belongs to one serial chain of balanced length.
        const visited = new Set<string>();
        const lengths: Array<number> = [];
        for (const root of roots) {
          let current: string | undefined = root;
          let count = 0;
          while (current !== undefined) {
            expect(visited.has(current)).toBe(false);
            visited.add(current);
            count += 1;
            const next = taskKeys.filter((key) => tasks[key]!.dependsOn?.[0] === current);
            expect(next.length).toBeLessThanOrEqual(1);
            current = next[0];
          }
          lengths.push(count);
        }
        expect(visited.size).toBe(keys.length);
        expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1);
      }

      // Completed tasks are omitted before chaining so remaining tasks never depend on a skipped task.
      const resumed = await loadFor(2, [keys[0]!, keys[3]!]);
      const resumedKeys = resumed["test-cache"]!.dependsOn!;
      expect(resumedKeys).toHaveLength(6);
      for (const key of resumedKeys) {
        const dep = resumed[key]!.dependsOn?.[0];
        if (dep !== undefined) expect(resumedKeys).toContain(dep);
      }

      for (const invalid of [0, -1, 1.5, "2"]) {
        await expect(loadFor(invalid)).rejects.toThrow("Invalid server test chain count");
      }
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("balances uneven apps/server groups and uncached server files across chains and matches countTestGroups", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-balance-"));
    try {
      const request = NodePath.join(directory, "request.json");
      const serverFiles = Array.from({ length: 24 }, (_, index) => `apps/server/b${index}.test.ts`);
      const uncachedFile = serverFiles[5]!;
      const files = [...serverFiles, "apps/web/w1.test.ts", "apps/web/w2.test.ts"];
      const groupSize = 4;

      const expectedCount = countTestGroups(
        { files, groupSize, uncached: [uncachedFile] },
        undefined,
        "linux",
      );
      expect(expectedCount.server).toBeGreaterThanOrEqual(4);
      const repoRootWithTrailingSlash =
        NodePath.resolve(import.meta.dirname, "../..") + NodePath.sep;
      expect(
        countTestGroups(
          { files, groupSize, uncached: [uncachedFile] },
          repoRootWithTrailingSlash,
          "linux",
        ),
      ).toEqual(expectedCount);
      expect(
        countTestGroups(
          { files: ["apps/web/w1.test.ts"], groupSize, uncached: [] },
          repoRootWithTrailingSlash,
          "linux",
        ),
      ).toEqual({ server: 0, other: 1 });
      expect(countTestGroups({ files: [], groupSize, uncached: [] }, undefined, "linux")).toEqual({
        server: 0,
        other: 0,
      });

      await NodeFSP.writeFile(
        request,
        JSON.stringify({
          files,
          groupSize,
          uncached: [uncachedFile],
          serverChains: 3,
        }),
      );
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
      const tasks = cachedTestTasks(undefined, undefined, "linux");
      const allKeys = tasks["test-cache"]!.dependsOn!;
      const serverKeys = allKeys.filter((key) => tasks[key]!.cwd === "apps/server");
      const webKeys = allKeys.filter((key) => tasks[key]!.cwd === "apps/web");

      expect({ server: serverKeys.length, other: webKeys.length }).toEqual(expectedCount);
      expect(webKeys.length).toBeGreaterThanOrEqual(1);
      for (const key of webKeys) expect(tasks[key]!.dependsOn).toBeUndefined();

      // Verify groups actually have uneven file counts and include the uncached singleton group.
      const filesInTask = (key: string) =>
        (tasks[key]!.command.match(/'\.\/[^']+\.test\.ts'/g) ?? []).length;
      const groupSizes = serverKeys.map(filesInTask);
      expect(new Set(groupSizes).size).toBeGreaterThan(1);
      const uncachedKey = serverKeys.find((key) => tasks[key]!.cache === false);
      expect(uncachedKey).toBeDefined();
      expect(filesInTask(uncachedKey!)).toBe(1);
      expect(tasks[uncachedKey!]!.command).toContain("./b5.test.ts");

      // Trace the 3 serial chains and verify load balancing by file count.
      const roots = serverKeys.filter((key) => tasks[key]!.dependsOn === undefined);
      expect(roots).toHaveLength(3);
      const chainFileTotals: Array<number> = [];
      const visited = new Set<string>();
      for (const root of roots) {
        let current: string | undefined = root;
        let totalFiles = 0;
        while (current !== undefined) {
          expect(visited.has(current)).toBe(false);
          visited.add(current);
          totalFiles += filesInTask(current);
          const next = serverKeys.filter((key) => tasks[key]!.dependsOn?.[0] === current);
          expect(next.length).toBeLessThanOrEqual(1);
          current = next[0];
        }
        chainFileTotals.push(totalFiles);
      }
      expect(visited.size).toBe(serverKeys.length);
      expect(chainFileTotals.reduce((a, b) => a + b, 0)).toBe(serverFiles.length);

      // Trailing-slash root must omit cwd for root-level tests (never emit cwd: "").
      await NodeFSP.writeFile(
        request,
        JSON.stringify({
          files: ["root.test.ts", "apps/server/b0.test.ts"],
          groupSize,
        }),
      );
      const trailingRootTasks = cachedTestTasks(undefined, repoRootWithTrailingSlash, "linux");
      const trailingKeys = trailingRootTasks["test-cache"]!.dependsOn!;
      const rootTask = trailingKeys
        .map((key) => trailingRootTasks[key]!)
        .find((task) => task.command.includes("./root.test.ts"));
      expect(rootTask).toBeDefined();
      expect("cwd" in rootTask!).toBe(false);
      const serverTask = trailingKeys
        .map((key) => trailingRootTasks[key]!)
        .find((task) => task.command.includes("./b0.test.ts"));
      expect(serverTask?.cwd).toBe("apps/server");
      expect(Math.max(...chainFileTotals) - Math.min(...chainFileTotals)).toBeLessThanOrEqual(
        Math.max(...groupSizes),
      );
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("runs recorded groups again exactly as they were, and only those", async () => {
    const directory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "cached-test-recorded-"),
    );
    try {
      const request = NodePath.join(directory, "request.json");
      const groupTasks = (raw?: string) => {
        const tasks = cachedTestTasks(raw, undefined, "linux");
        return tasks["test-cache"]!.dependsOn!.map((key) => tasks[key]!);
      };
      const load = async (body: object) => {
        await NodeFSP.writeFile(request, JSON.stringify({ groupSize: 5, ...body }));
        return groupTasks();
      };
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
      const files = [
        "apps/web/a.test.ts",
        "apps/web/b.test.ts",
        "apps/web/c.test.ts",
        "apps/server/d.test.ts",
      ];
      // No run of this checkout groups these files so: "c" before "a", and "b" apart from both.
      const groups = [
        ["apps/web/c.test.ts", "apps/web/a.test.ts"],
        ["apps/server/d.test.ts"],
        [ANY_ORDER_FLAG, "apps/server/d.test.ts"],
        [ANY_ORDER_FLAG, "apps/web/b.test.ts"],
      ];
      // A nested Vite+ run gets the request as text.
      const asText = groupTasks(JSON.stringify({ files, groupSize: 5, groups }));
      for (const tasks of [await load({ files, groups }), asText]) {
        expect(
          tasks
            .map((task) => [
              task.cwd,
              task.command.match(/--any-order|\.\/[^']+\.test\.ts/g)?.join(" "),
            ])
            .sort(),
        ).toEqual([
          ["apps/server", "--any-order ./d.test.ts"],
          ["apps/server", "./d.test.ts"],
          ["apps/web", "--any-order ./b.test.ts"],
          ["apps/web", "./c.test.ts ./a.test.ts"],
        ]);
      }
      expect(countTestGroups({ files, groupSize: 5, groups }, undefined, "linux")).toEqual({
        server: 2,
        other: 2,
      });

      const unrequested = "apps/web/unrequested.test.ts";
      for (const invalid of [
        "a",
        [[]],
        [[1]],
        [[unrequested]],
        [[ANY_ORDER_FLAG]],
        [[ANY_ORDER_FLAG, unrequested]],
      ]) {
        await expect(load({ files, groups: invalid })).rejects.toThrow(
          "Invalid recorded test groups",
        );
      }
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("finds the recorded groups this checkout can still replay", async () => {
    const directory = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "cached-test-replayable-"),
    );
    try {
      for (const name of ["web", "server"]) {
        const source = NodePath.join(directory, "apps", name);
        await NodeFSP.mkdir(source, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(source, "package.json"),
          JSON.stringify({ name, scripts: { test: "vp test run" } }),
        );
        for (const file of ["a", "b", "live"]) {
          await NodeFSP.writeFile(NodePath.join(source, `${file}.test.ts`), "");
        }
      }
      const whole = ["apps/web/b.test.ts", "apps/web/a.test.ts"];
      const inAnyOrder = [ANY_ORDER_FLAG, "apps/web/a.test.ts"];
      const groups = [
        whole,
        ["apps/web/a.test.ts", "apps/web/deleted.test.ts"],
        ["apps/web/a.test.ts", "apps/server/a.test.ts"],
        ["apps/server/live.test.ts"],
        ["../outside.test.ts"],
        [],
        inAnyOrder,
        [ANY_ORDER_FLAG, "apps/web/deleted.test.ts"],
        [ANY_ORDER_FLAG, "apps/server/live.test.ts"],
      ];
      expect(replayableGroups(groups, ["apps/server/live.test.ts"], directory, "linux")).toEqual([
        whole,
        inAnyOrder,
      ]);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("schedules apps/server chains by duration-weighted LPT from shardWeights.json without changing commands or cache keys", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-lpt-"));
    try {
      const serverDir = NodePath.join(directory, "apps", "server");
      await NodeFSP.mkdir(NodePath.join(serverDir, "src", "testUtils"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(serverDir, "package.json"),
        JSON.stringify({ name: "server", scripts: { test: "vp test run" } }),
      );
      const weights: Record<string, number> = {
        "src/a-heavy.test.ts": 25,
        "src/b-small.test.ts": 2,
        "src/c-heavy.test.ts": 20,
        "src/d-small.test.ts": 2,
        "src/e-small.test.ts": 2,
        "src/f-small.test.ts": 2,
        "src/g-small.test.ts": 2,
      };
      // Include one unrecorded file to confirm fallback weight works alongside recorded weights.
      const files = [
        ...Object.keys(weights).map((file) => `apps/server/${file}`),
        "apps/server/src/h-unrecorded.test.ts",
      ];
      const request = NodePath.join(directory, "request.json");
      await NodeFSP.writeFile(
        request,
        JSON.stringify({
          files,
          groupSize: 1,
          serverChains: 2,
        }),
      );
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);

      // Baseline without shardWeights.json: commands, keys, and cache configs must stay identical.
      const unweighted = cachedTestTasks(undefined, directory, "linux");

      await writeLinuxDurations(serverDir, weights);
      const weighted = cachedTestTasks(undefined, directory, "linux");

      const keys = weighted["test-cache"]!.dependsOn!;
      expect(keys).toEqual(unweighted["test-cache"]!.dependsOn!);
      for (const key of keys) {
        expect(weighted[key]!.command).toBe(unweighted[key]!.command);
        expect(weighted[key]!.cache).toEqual(unweighted[key]!.cache);
      }

      const fileOf = (key: string) => {
        const match = weighted[key]!.command.match(/'\.\/([^']+\.test\.ts)'/);
        if (match?.[1] === undefined) {
          throw new Error(`Expected test file in command: ${weighted[key]!.command}`);
        }
        return match[1];
      };
      const weightOf = (file: string) => weights[file] ?? 2;

      // Both heavy suites must start as roots on separate chains (file-count scheduling would put
      // indices 0 and 2 — both heavy suites — on the same chain).
      const roots = keys.filter((key) => weighted[key]!.dependsOn === undefined);
      expect(roots).toHaveLength(2);
      expect(roots.map(fileOf).toSorted()).toEqual(["src/a-heavy.test.ts", "src/c-heavy.test.ts"]);

      const chainWeights: Array<number> = [];
      const visited = new Set<string>();
      for (const root of roots) {
        let current: string | undefined = root;
        let total = 0;
        while (current !== undefined) {
          expect(visited.has(current)).toBe(false);
          visited.add(current);
          total += weightOf(fileOf(current));
          const next = keys.filter((key) => weighted[key]!.dependsOn?.[0] === current);
          expect(next.length).toBeLessThanOrEqual(1);
          current = next[0];
        }
        chainWeights.push(total);
      }
      expect(visited.size).toBe(keys.length);
      // The unmeasured file uses the platform median of 2 ms.
      expect(Math.max(...chainWeights)).toBeLessThanOrEqual(29);
      expect(Math.max(...chainWeights) - Math.min(...chainWeights)).toBeLessThanOrEqual(2);

      // A broken table must not silently change the schedule.
      await NodeFSP.writeFile(
        NodePath.join(serverDir, "src", "testUtils", "shardWeights.json"),
        "{not-json",
      );
      expect(() => cachedTestTasks(undefined, directory, "linux")).toThrow(SyntaxError);
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  const requestEnv = (...entries: ReadonlyArray<string>) =>
    changedTestRequestEnv("file", "runtime", 1, "cache", "state", "head", "install", {
      PATH: entries.join(NodePath.delimiter),
    });
  const request = (...entries: ReadonlyArray<string>) => {
    const { PATH: path, T3_CHECK_CHANGED_TEST_PATH: key } = requestEnv(...entries);
    expect(path).toBe(entries.join(NodePath.delimiter));
    return key;
  };
  const withFolders = async (
    folders: Readonly<Record<string, ReadonlyArray<string>>>,
    check: (root: string) => void | Promise<void>,
  ) => {
    // A long name, or one such as "%temp" or "/dev/shm", makes every folder in it one whose programs
    // are not certain.
    const own = NodeFS.realpathSync(tracedTempDir());
    const temporary = /^[\w /.-]{1,100}$/.test(own) ? own : NodeFS.realpathSync("/tmp");
    const root = await NodeFSP.mkdtemp(NodePath.join(temporary, "search-path-"));
    try {
      for (const [folder, programs] of Object.entries(folders)) {
        await NodeFSP.mkdir(NodePath.join(root, folder), { recursive: true });
        for (const name of programs)
          await NodeFSP.writeFile(NodePath.join(root, folder, name), "", { mode: 0o755 });
      }
      await check(root);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  };

  // The programs a shell itself starts for these names, with each search path. dash ends at a file in
  // `folder%func` that defines no function of its name, so each look-up has a subshell of its own.
  const startedByShell = (
    paths: ReadonlyArray<string>,
    names: ReadonlyArray<string>,
    cwd: string,
  ) => {
    const script = `while IFS= read -r PATH; do for name in ${names.join(" ")}; do (command -v "$name"); done; echo ";"; done`;
    const shell = NodeChildProcess.spawnSync("/bin/sh", ["-c", script], {
      cwd,
      encoding: "utf8",
      input: `${paths.join("\n")}\n`,
      timeout: 30_000,
    });
    expect(shell.error).toBeUndefined();
    const programs = shell.stdout.split(";\n").slice(0, -1);
    expect(programs, shell.stderr).toHaveLength(paths.length);
    return programs;
  };

  it.skipIf(isWindowsHost)(
    "shares test results between the search path orders that find the same programs, and no others",
    async () => {
      const folders = {
        manager: ["node", "vp"],
        local: ["Node", "rclone", "node.sh"],
        system: ["rclone", "python"],
        python: ["python"],
        "start/bin": ["vp", "rclone"],
      };
      const names = ["manager", "local", "system", "python", "missing", "bin"];
      // A disk that ignores case finds `Node` as `node`. What the relative "bin" holds depends on
      // the folder a command starts in.
      const shared = [
        ["manager", "local"],
        ["local", "system"],
        ["system", "python"],
        ...names.filter((name) => name !== "bin").map((name) => [name, "bin"]),
      ];
      const ordersOf = (rest: ReadonlyArray<string>): Array<ReadonlyArray<string>> =>
        rest.length === 0
          ? [[]]
          : rest.flatMap((first) =>
              ordersOf(rest.filter((name) => name !== first)).map((order) => [first, ...order]),
            );
      await withFolders(folders, (root) => {
        const checks = ordersOf(names).map((order) => {
          const entries = order.map((name) => (name === "bin" ? name : NodePath.join(root, name)));
          const kept = shared.map(([one, two]) => order.indexOf(one!) < order.indexOf(two!)).join();
          return { kept, path: entries.join(NodePath.delimiter), key: request(...entries) };
        });
        const sharing = Map.groupBy(checks, ({ key }) => key);
        expect(new Set(checks.map(({ kept, key }) => kept + key)).size).toBe(sharing.size);
        expect(new Set(checks.map(({ kept }) => kept)).size).toBe(sharing.size);
        expect(sharing.size).toBeLessThan(checks.length / 2);

        const programs = startedByShell(
          checks.map(({ path }) => path),
          ["node", "vp", "rclone", "python", "node.sh"],
          NodePath.join(root, "start"),
        );
        const found = new Set(checks.map(({ key }, at) => JSON.stringify([key, programs[at]])));
        expect(found.size).toBe(sharing.size);
      });
    },
  );

  it.skipIf(isWindowsHost)("gives a search path folder of each checkout the same key", () => {
    const [one, two] = ["/missing/one", "/missing/my work/two"];
    expect(searchPathKey(`${one}/bin`, one)).toBe(searchPathKey(`${two}/bin`, two));
    expect(searchPathKey(`${one}/bin`, two)).not.toBe(searchPathKey(`${two}/bin`, two));
    // A shell reads an empty entry as the folder it starts in.
    expect(searchPathKey("/usr:", one)).not.toBe(searchPathKey("/usr:", two));
  });

  it.skipIf(isWindowsHost)(
    "shares a search path folder between checkouts only where a shell starts the same program",
    () => {
      // dash takes `folder%func` for `folder`, and only to load functions from it.
      const roots = ["one", "two", "one%func", "data%func/three", "a b"];
      const below = ["", "/", "/bin", "/bin%func", "/..%func", "/link", "/link/../bin", "/missing"];
      const folders = roots.flatMap((root) => [root, `${root}/bin`]);
      return withFolders(
        Object.fromEntries([...folders, "other"].map((folder) => [folder, ["tool"]])),
        async (base) => {
          const other = NodePath.join(base, "other");
          for (const root of ["one", "two"])
            await NodeFSP.symlink(other, NodePath.join(base, root, "link"));
          const checks = roots.flatMap((name) =>
            below.map((names) => {
              const root = NodePath.join(base, name);
              const path = `${root}${names}:${other}`;
              return { root, names, path, key: searchPathKey(path, root) };
            }),
          );
          const programs = startedByShell(
            checks.map(({ path }) => path),
            ["tool"],
            base,
          );
          const places = checks.map(({ root, names, key }, at) => {
            const program = programs[at]!;
            const inside = program.startsWith(`${root}/`) ? program.slice(root.length) : program;
            return { root, names, key, inside };
          });
          const shared = [...Map.groupBy(places, ({ key }) => key).values()].filter(
            (group) => group.length > 1,
          );
          // The last of these three has no link.
          expect(shared.map((group) => group.map(({ names }) => names))).toEqual([
            ["", "", ""],
            ["/bin", "/bin", "/bin"],
            ["/link", "/link"],
            ["/missing", "/missing", "/missing"],
          ]);
          for (const group of shared)
            expect(new Set(group.map(({ inside }) => inside)).size, group[0]!.names).toBe(1);
        },
      );
    },
  );

  // PowerShell drops the blanks around each folder, and skips one that then equals an earlier one
  // whatever its case. So each of these beside `one` is searched only where it comes first.
  const readAlike = ["one ", "one\t", "one\u00a0", "one\u0085", "One", "ONE", "One "];

  it.skipIf(isWindowsHost)(
    "keeps the order of search path folders that PowerShell reads as one",
    () =>
      withFolders({ one: ["tool"], two: ["tool", "other"] }, async (root) => {
        const [one, two] = [NodePath.join(root, "one"), NodePath.join(root, "two")];
        const third = NodePath.join(root, "third");
        for (const spelling of readAlike) {
          const alike = NodePath.join(root, spelling);
          expect(request(one, alike, two), spelling).not.toBe(request(alike, one, two));
          // Without the other one, only a blank at its end leaves a folder in doubt.
          expect(request(alike, third) === request(third, alike), spelling).toBe(
            /\w$/.test(spelling),
          );
        }
        const three = ["one", "One", "ONE"].map((name) => NodePath.join(root, name));
        expect(request(...three)).not.toBe(request(...three.toReversed()));
        const spaced = NodePath.join(root, "o ne");
        expect(request(spaced, third)).toBe(request(third, spaced));
      }),
  );

  it.skipIf(isWindowsHost)(
    "tells checkouts apart when PowerShell reads a folder of one and another folder as one",
    () => {
      const [one, two] = ["/missing/one", "/missing/two"];
      const key = (root: string, ...entries: ReadonlyArray<string>) =>
        searchPathKey([`${root}/bin`, ...entries].join(":"), root);
      expect(key(one, "/usr")).toBe(key(two, "/usr"));
      for (const spelling of ["One/bin", "one/BIN", "one/bin ", "one/bin\u0085"])
        expect(key(one, `/missing/${spelling}`), spelling).not.toBe(
          key(two, `/missing/${spelling}`),
        );
      // Without its blank, the first two are the folder above each checkout.
      for (const climbing of ["/.. ", "/..\u00a0", "/bin "])
        expect(searchPathKey(one + climbing, one)).not.toBe(searchPathKey(two + climbing, two));
    },
  );

  it.skipIf(isWindowsHost)("counts a search path folder that is listed again once", () => {
    for (const again of ["/usr", "bin"])
      expect(request("/", again, "/", again)).toBe(request("/", again));
  });

  it.skipIf(isWindowsHost)("tells an empty search path from one of empty entries", () => {
    expect(request("")).not.toBe(request("", ""));
  });

  it.skipIf(isWindowsHost)("keeps the order of a search path with very many folders", () => {
    const folders = Array.from({ length: 10_000 }, (_, at) => `/missing/${at}`);
    expect(request(...folders)).not.toBe(request(...folders.toReversed()));
    const usual = folders.slice(0, 100);
    expect(request(...usual)).toBe(request(...usual.toReversed()));
    const inside = (root: string, others: ReadonlyArray<string>) =>
      searchPathKey([`${root}/bin`, ...others].join(":"), root);
    expect(inside("/one", usual)).toBe(inside("/two", usual));
    expect(inside("/one", folders)).not.toBe(inside("/two", folders));
  });

  it.skipIf(isWindowsHost)("starts a process with the key of any search path", () => {
    // Each of these is written with the checkout's folder, which makes them far longer together.
    const outside = Array.from({ length: 4_000 }, (_, at) => `../bin${at % 300}`);
    const absolute = Array.from({ length: 8_500 }, (_, at) => `/missing/${at}`);
    for (const entries of [outside, absolute, ["/missing"], [""], [...outside.slice(0, 200), ""]]) {
      const started = NodeChildProcess.spawnSync(process.execPath, ["--version"], {
        encoding: "utf8",
        env: requestEnv(...entries),
        timeout: 30_000,
      });
      expect(started.error).toBeUndefined();
      expect(started.stdout).toBe(`${process.version}\n`);
    }
  });

  it.skipIf(isWindowsHost)(
    "compares program names as a disk that ignores case and joiners does",
    () =>
      withFolders({ one: [], two: [], ksh: ["\u200d.Paths"] }, async (root) => {
        const [one, two] = [NodePath.join(root, "one"), NodePath.join(root, "two")];
        const ksh = NodePath.join(root, "ksh");
        expect(request(one, ksh)).not.toBe(request(ksh, one));
        const keptApart = async (first: string, second: string) => {
          const files = [NodePath.join(one, first), NodePath.join(two, second)];
          for (const file of files) await NodeFSP.writeFile(file, "");
          const apart = request(one, two) !== request(two, one);
          for (const file of files) await NodeFSP.rm(file);
          return apart;
        };
        expect(await keptApart("tool", "other")).toBe(false);
        for (const [first, second] of [
          ["tool", "Tool.ps1"],
          ["tool", "\u200dtool.ps1"],
          [".hidden", "\u200d.hidden"],
          [".hidden", ".hidden.ps1"],
          ["\u200d", "\u200d.ps1"],
          ["straße", "STRASSE.ps1"],
        ] as const)
          expect(await keptApart(first, second), second).toBe(true);
      }),
  );

  it.skipIf(isWindowsHost)(
    "runs tests again once other search path folders share a program name",
    () =>
      withFolders({ early: ["one"], kept: ["two"], late: [] }, async (root) => {
        const folders = ["early", "kept", "late"].map((name) => NodePath.join(root, name));
        const late = (name = "") => NodePath.join(root, "late", name);
        const keys = () => [folders, folders.toReversed()].map((order) => request(...order));
        const apart = keys();
        expect(apart[0]).toBe(apart[1]);

        await NodeFSP.writeFile(late("three"), "");
        expect(keys()).toEqual(apart);

        await NodeFSP.writeFile(late("one"), "");
        const withEarly = keys();
        await NodeFSP.rename(late("one"), late("two"));
        expect(new Set([...apart, ...withEarly, ...keys()]).size).toBe(5);

        // PowerShell starts one.ps1 as `one`, and a disk may ignore case.
        await NodeFSP.rename(late("two"), late("One.ps1"));
        expect(keys()).toEqual(withEarly);

        await NodeFSP.rm(late(), { recursive: true });
        expect(keys()).toEqual(apart);
      }),
  );

  it.skipIf(isWindowsHost)("follows the links of a search path folder", () =>
    withFolders({ one: ["a"], "deep/inner/bin": ["b"], "deep/two": ["a"] }, async (root) => {
      const links = {
        "to-deep": `${root}/deep/`,
        "to-inner": "to-deep/inner",
        "to-gone": "missing",
      };
      for (const [name, target] of Object.entries(links))
        await NodeFSP.symlink(target, NodePath.join(root, name));
      for (let count = 1; count <= 33; count += 1)
        await NodeFSP.symlink(`links-${count - 1}`, NodePath.join(root, `links-${count}`));
      const mayMove = (name: string) => {
        const [one, folder] = [`${root}/one`, NodePath.resolve(root, name)];
        return request(one, folder) === request(folder, one);
      };
      const certain = [
        "to-deep/inner",
        "to-inner/bin",
        "to-gone",
        "to-gone/bin",
        "/developer/bin",
        "links-32",
      ];
      for (const folder of certain) expect(mayMove(folder), folder).toBe(true);
      expect(mayMove("to-deep/two")).toBe(false);
      // macOS gives up at a path of more links.
      expect(mayMove("links-33")).toBe(false);
    }),
  );

  // Runs `check` while each look at a path of the file system goes through `each`.
  const lookingThrough = (
    each: (path: string, look: () => unknown) => unknown,
    check: () => string | undefined,
  ) => {
    const fs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
    const spies = (["lstatSync", "readlinkSync", "readdirSync"] as const).map((name) => {
      const look = fs[name] as (path: string, options?: unknown) => unknown;
      const through = (path: string, options?: unknown) => each(path, () => look(path, options));
      return vi.spyOn(fs, name).mockImplementation(through as never);
    });
    NodeModule.syncBuiltinESMExports();
    try {
      return check();
    } finally {
      for (const spy of spies) spy.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  };

  it.skipIf(isWindowsHost)("reads a search path folder whose link changes meanwhile", () =>
    withFolders({ one: ["a"], real: ["a"], other: ["b"], "odd;": ["b"] }, async (root) => {
      const [one, link] = [NodePath.join(root, "one"), NodePath.join(root, "link")];
      const real = NodePath.join(root, "real");
      const setTo = (target: string | undefined) => {
        NodeFS.rmSync(link, { recursive: true, force: true });
        if (target === "a folder") NodeFS.mkdirSync(link);
        else if (target !== undefined) NodeFS.symlinkSync(target, link);
      };
      // Changes the link right after the given look at it, or at the folder it leads to.
      const keyWhileItChanges = (target: string | undefined, at: number) => {
        let looks = 0;
        const change = (path: string, look: () => unknown) => {
          try {
            return look();
          } finally {
            if ((path === link || path === real) && ++looks === at) setTo(target);
          }
        };
        const key = lookingThrough(change, () => request(link, one));
        expect(looks).toBeGreaterThanOrEqual(at);
        return key;
      };
      const keyOf = (target: string | undefined) => {
        setTo(target);
        return request(link, one);
      };
      expect(keyOf("other")).not.toBe(keyOf(real));
      for (const target of [undefined, "a folder", "link", "other", "odd;"]) {
        const possible = [keyOf(real), keyOf(target)];
        for (const at of [1, 2, 3]) {
          setTo(real);
          expect(possible, `${target} at ${at}`).toContain(keyWhileItChanges(target, at));
        }
      }
    }),
  );

  // A key that mixes two states can call folders independent that share a program in both of them.
  it.skipIf(isWindowsHost)("gives a search path the key of one state while that changes", () =>
    withFolders(
      {
        fallback: ["tool"],
        shared: ["tool"],
        "old/one": ["a"],
        "old/two": ["a"],
        "new/one": ["b"],
        "new/two": ["b"],
        "folder/one": ["a"],
        "folder/two": ["a"],
        single: ["a"],
      },
      async (root) => {
        const at = (name: string) => NodePath.join(root, name);
        const linkTo = (target: string, name: string) => {
          NodeFS.symlinkSync(target, at("next"));
          NodeFS.renameSync(at("next"), at(name));
        };
        // Both of these lead through `current` twice, and to the same folder whichever it names.
        linkTo("../current/oldbin", "old/tools");
        linkTo("../shared", "old/oldbin");
        linkTo("../current/newbin", "new/tools");
        linkTo("../shared", "new/newbin");
        linkTo("single", "again");
        const program = (name: string) => () => {
          for (const file of NodeFS.readdirSync(at("single")))
            NodeFS.renameSync(at(`single/${file}`), at(`single/${name}`));
        };
        const current = [() => linkTo("old", "current"), () => linkTo("new", "current")] as const;
        const asFolder = () => {
          if (!NodeFS.existsSync(at("folder"))) return;
          NodeFS.rmSync(at("place"), { force: true });
          NodeFS.renameSync(at("folder"), at("place"));
        };
        const asLink = () => {
          if (!NodeFS.existsSync(at("folder"))) NodeFS.renameSync(at("place"), at("folder"));
          linkTo("new", "place");
        };
        const cases = [
          { folders: ["current/tools", "fallback"], states: current },
          { folders: ["current/one", "current/two"], states: current },
          { folders: ["place/one", "place/two"], states: [asFolder, asLink] as const },
          { folders: ["single", "again"], states: [program("a"), program("b")] as const },
        ];
        for (const { folders, states } of cases) {
          const keyOf = (order: ReadonlyArray<string>) => request(...order.map(at));
          const settled = (order: ReadonlyArray<string>) =>
            states.map((enter) => {
              enter();
              return keyOf(order);
            });
          const reversed = folders.toReversed();
          for (const key of settled(folders)) expect(settled(reversed)).not.toContain(key);
          for (const order of [folders, reversed])
            for (const [enter, leave] of [states, states.toReversed()]) {
              const possible = settled(order);
              let looks = 0;
              for (let change = 1; change === 1 || looks >= change - 1; change += 1) {
                enter!();
                looks = 0;
                const key = lookingThrough(
                  (_path, look) => {
                    try {
                      return look();
                    } finally {
                      looks += 1;
                      if (looks === change) leave!();
                    }
                  },
                  () => keyOf(order),
                );
                expect(possible, `${order.join(":")} at look ${change}`).toContain(key);
              }
              expect(looks).toBeGreaterThan(2);
            }
        }
      },
    ),
  );

  it.skipIf(isWindowsHost)("keeps the place of a folder whose link it may not read", () =>
    withFolders({ one: ["a"], real: ["b"] }, async (root) => {
      const [one, link] = [NodePath.join(root, "one"), NodePath.join(root, "link")];
      await NodeFSP.symlink("real", link);
      const settled = request(link, one);
      expect(settled).toBe(request(one, link));
      const keyDenied = (times: number, ...order: [string, string]) => {
        let looks = 0;
        return lookingThrough(
          (path, look) => {
            const found = look();
            if (path !== link || Array.isArray(found) || ++looks > times) return found;
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          },
          () => request(...order),
        );
      };
      expect(keyDenied(Infinity, link, one)).not.toBe(keyDenied(Infinity, one, link));
      expect(keyDenied(1, link, one)).toBe(settled);
    }),
  );

  it.skipIf(isWindowsHost)("keeps the order of a search path that never stops changing", () =>
    withFolders({ one: ["a"], other: ["a"] }, async (root) => {
      const [one, other] = [NodePath.join(root, "one"), NodePath.join(root, "other")];
      const [a, b] = [NodePath.join(one, "a"), NodePath.join(one, "b")];
      // Each reading ends with the other program, so `other` shares one in every second reading only.
      const keyOf = (...order: [string, string]) =>
        lookingThrough(
          (path, look) => {
            const found = look();
            if (path === one && Array.isArray(found))
              if (NodeFS.existsSync(a)) NodeFS.renameSync(a, b);
              else NodeFS.renameSync(b, a);
            return found;
          },
          () => request(...order),
        );
      expect(keyOf(one, other)).not.toBe(keyOf(other, one));
    }),
  );

  it.skipIf(isWindowsHost)("keeps the place of a folder whose programs are not certain", () =>
    withFolders({ one: ["a"], ksh: [".paths"], "a;b": ["b"], "deep/inner": [] }, async (root) => {
      const [one, link] = [NodePath.join(root, "one"), NodePath.join(root, "link")];
      const links = {
        own: "/proc/self/cwd",
        "to-own": "own",
        descriptors: "/dev/fd",
        loop: "loop",
        climbing: "link/../inner",
        odd: "a;b",
      };
      const again = "again".repeat(20);
      const others = {
        link: "deep/inner",
        "deep/inner/up": "../away",
        "deep/away": "/proc/self/cwd",
        top: "/",
        [again]: ".",
      };
      for (const [name, target] of Object.entries({ ...others, ...links }))
        await NodeFSP.symlink(target, NodePath.join(root, name));
      const uncertain = [
        "",
        "bin",
        "~/bin",
        `${root}/ksh`,
        `${root}/a;b`,
        `${root}/deep%func`,
        "/opt/ast/bin",
        ...Object.keys(links).flatMap((name) => [`${root}/${name}`, `${root}/${name}/bin`]),
        `${link}/../one`,
        `${link}/up`,
        `${root}/top/proc/${process.pid}/task`,
        // A missing program ends a search at a file with another error than one at a folder.
        `${one}/a`,
        `${one}/a/below`,
        `${root}/deep/`,
        `${root}/deep/../deep`,
        // The system takes no longer path, so a search can end at this folder.
        `/${"missing/".repeat(500)}missing`,
        `${root}/${`${again}/`.repeat(6)}deep`,
        "/proc",
        "/proc/self/cwd/bin",
        "/dev",
        "/dev/fd",
      ];
      for (const entry of uncertain)
        for (const other of [one, "other"])
          expect(request(other, entry), entry.slice(0, 80)).not.toBe(request(entry, other));
    }),
  );

  it.skipIf(isWindowsHost)("keeps the place of a folder it may not list", ({ skip }) =>
    withFolders({ one: ["a"], unlisted: ["b"] }, async (root) => {
      const [one, unlisted] = [NodePath.join(root, "one"), NodePath.join(root, "unlisted")];
      await NodeFSP.chmod(unlisted, 0o300);
      try {
        const listed = await NodeFSP.readdir(unlisted).then(
          () => true,
          () => false,
        );
        skip(listed, "this account may list every folder");
        expect(request(one, unlisted)).not.toBe(request(unlisted, one));
      } finally {
        await NodeFSP.chmod(unlisted, 0o700);
      }
    }),
  );

  it("keeps the exact order of a Windows search path", () => {
    const [one, two] = [String.raw`C:\missing\one`, String.raw`C:\missing\two`];
    const inside = String.raw`C:\repo\bin`;
    const orders = [
      [one, two],
      [two, one],
      [two, one, two],
      [],
      // A command on another drive reads the one without a drive there.
      [inside, String.raw`\repo\bin`],
      [String.raw`\repo\bin`, inside],
    ];
    const keys = orders.map((order) =>
      searchPathKey(order.join(";"), String.raw`C:\repo`, NodePath.win32),
    );
    expect(new Set(keys).size).toBe(orders.length);
  });

  it("normalizes every Windows PATH spelling and quoted wrapper before fingerprinting", () => {
    const tools = String.raw`C:\Windows\System32`;
    const path = String.raw`"C:\tmp\arg0\codex-arg0abc";${tools}`;
    for (const source of [
      { Path: path },
      { PATH: undefined, Path: path },
      { PATH: path, Path: "stale", paTh: "other" },
    ]) {
      const env: NodeJS.ProcessEnv = changedTestRequestEnv(
        "file",
        "runtime",
        1,
        "cache",
        "state",
        "head",
        "install",
        source,
        NodePath.win32,
      );
      for (const key of ["PATH", ...Object.keys(source)]) expect(env[key]).toBe(tools);
      expect(env.T3_CHECK_CHANGED_TEST_PATH).toBe(searchPathKey(tools, undefined, NodePath.win32));
    }
  });

  it("limits edited flags to the files in the requested Vitest group", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "edited-"));
    try {
      const request = NodePath.join(directory, "request.json");
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
      await NodeFSP.writeFile(NodePath.join(directory, "Choice.test.ts"), "");
      const edited = (await NodeFSP.stat(NodePath.join(directory, "choice.test.ts")).catch(
        () => undefined,
      ))
        ? "choice.test.ts"
        : "Choice.test.ts";
      await NodeFSP.writeFile(
        request,
        JSON.stringify({
          files: [edited, "explicit.test.ts"],
          edited: [edited, ".github/scripts/node.test.cjs"],
          groupSize: 1,
        }),
      );
      const tasks = cachedTestTasks(undefined, directory, "win32");
      const commands = Object.values(tasks).map((task) => task.command);
      expect(commands.find((command) => command?.includes("Choice.test.ts"))).toContain(":edited:");
      expect(commands.find((command) => command?.includes("explicit.test.ts"))).not.toContain(
        "--passWithNoTests",
      );
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("runs direct shared tests before other groups without changing commands or cache keys", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-shared-"));
    try {
      const request = NodePath.join(directory, "request.json");
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);
      const files = ["packages/shared/a.test.ts", "packages/shared/b.test.ts"];
      const load = async (priority: string[], completed: string[] = []) => {
        await NodeFSP.writeFile(
          request,
          JSON.stringify({ files, groupSize: 1, priority, completed }),
        );
        return cachedTestTasks(undefined);
      };
      const baseline = await load([]);
      const [other, direct] = baseline["test-cache"]!.dependsOn! as [string, string];
      const priority = [files[1]!];
      const tasks = await load(priority);
      expect(tasks[other]).toEqual({ ...baseline[other], dependsOn: [direct] });
      expect(tasks[direct]).toEqual(baseline[direct]);
      expect((await load(priority, [direct]))[other]).toEqual(baseline[other]);
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("moves priority apps/server groups to the front of their chains without changing group membership, chain loads, commands, or cache keys", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-test-prio-"));
    try {
      const serverDir = NodePath.join(directory, "apps", "server");
      await NodeFSP.mkdir(NodePath.join(serverDir, "src", "testUtils"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(serverDir, "package.json"),
        JSON.stringify({ name: "server", scripts: { test: "vp test run" } }),
      );
      const weights: Record<string, number> = {
        "src/a-heavy.test.ts": 25,
        "src/b-heavy.test.ts": 20,
        "src/c-medium.test.ts": 10,
        "src/d-medium.test.ts": 8,
        "src/e-small.test.ts": 2,
        "src/f-small.test.ts": 2,
        "src/g-small.test.ts": 2,
      };
      await writeLinuxDurations(serverDir, weights);
      // The unmeasured test receives the median of 8 ms.
      const agentContextBudget = "apps/server/src/provider/AgentContextBudget.test.ts";
      const files = [
        ...Object.keys(weights).map((file) => `apps/server/${file}`),
        agentContextBudget,
      ];
      const request = NodePath.join(directory, "request.json");
      vi.stubEnv("T3_CHECK_CHANGED_TEST_REQUEST", request);

      await NodeFSP.writeFile(request, JSON.stringify({ files, groupSize: 1, serverChains: 2 }));
      const baseline = cachedTestTasks(undefined, directory, "linux");

      await NodeFSP.writeFile(
        request,
        JSON.stringify({
          files,
          groupSize: 1,
          serverChains: 2,
          priority: [agentContextBudget],
        }),
      );
      const prioritized = cachedTestTasks(undefined, directory, "linux");

      const keys = prioritized["test-cache"]!.dependsOn!;
      expect(keys).toEqual(baseline["test-cache"]!.dependsOn!);
      for (const key of keys) {
        expect(prioritized[key]!.command).toBe(baseline[key]!.command);
        expect(prioritized[key]!.cache).toEqual(baseline[key]!.cache);
      }

      const fileOf = (tasks: ReturnType<typeof cachedTestTasks>, key: string) => {
        const match = tasks[key]!.command.match(/'\.\/([^']+\.test\.ts)'/);
        if (match?.[1] === undefined) {
          throw new Error(`Expected test file in command: ${tasks[key]!.command}`);
        }
        return match[1];
      };
      const weightOf = (file: string) => weights[file] ?? 8;
      const chainsOf = (tasks: ReturnType<typeof cachedTestTasks>) => {
        const taskKeys = tasks["test-cache"]!.dependsOn!;
        const roots = taskKeys.filter((key) => tasks[key]!.dependsOn === undefined);
        return roots.map((root) => {
          const members: Array<string> = [];
          let current: string | undefined = root;
          while (current !== undefined) {
            members.push(fileOf(tasks, current));
            current = taskKeys.find((key) => tasks[key]!.dependsOn?.[0] === current);
          }
          return members;
        });
      };

      const baselineChains = chainsOf(baseline);
      const prioritizedChains = chainsOf(prioritized);

      // Baseline places the unmeasured file after heavier groups.
      const baselineAcbChain = baselineChains.find((chain) =>
        chain.includes("src/provider/AgentContextBudget.test.ts"),
      );
      expect(baselineAcbChain?.indexOf("src/provider/AgentContextBudget.test.ts")).toBeGreaterThan(
        0,
      );

      // Prioritized moves AgentContextBudget.test.ts to first in its chain while keeping all other
      // groups heaviest-first and preserving exact chain membership and loads (0% delta <= 1%).
      const prioritizedAcbChain = prioritizedChains.find((chain) =>
        chain.includes("src/provider/AgentContextBudget.test.ts"),
      );
      expect(prioritizedAcbChain?.[0]).toBe("src/provider/AgentContextBudget.test.ts");
      const remainingWeights = prioritizedAcbChain!.slice(1).map(weightOf);
      expect(remainingWeights).toEqual(remainingWeights.toSorted((a, b) => b - a));

      const sortedLoads = (chains: ReadonlyArray<ReadonlyArray<string>>) =>
        chains
          .map((chain) => chain.reduce((sum, file) => sum + weightOf(file), 0))
          .toSorted((a, b) => a - b);
      expect(sortedLoads(prioritizedChains)).toEqual(sortedLoads(baselineChains));

      // Rejects malformed priority entries.
      await NodeFSP.writeFile(
        request,
        JSON.stringify({ files, groupSize: 1, serverChains: 2, priority: [123] }),
      );
      expect(() => cachedTestTasks(undefined, directory, "linux")).toThrow(
        "Invalid priority test files",
      );
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  // Vite+ 1.4's file tracker crashed MSYS programs, so groups once ran uncached on Windows;
  // 1.8 fixed that, and "pushes to a local repository from a test group" guards it.
  it("caches groups on Windows as on Linux", () => {
    const raw = JSON.stringify({ files: ["a.test.ts", "b.test.ts"], groupSize: 1 });
    const groups = (platform: NodeJS.Platform) =>
      Object.entries(cachedTestTasks(raw, undefined, platform)).filter(
        ([name]) => name !== "test-cache",
      );
    expect(groups("win32").length).toBeGreaterThan(0);
    for (const platform of ["win32", "linux"] as const) {
      for (const [, task] of groups(platform)) {
        expect(task.cache && task.cache.input).toContainEqual({ auto: true });
      }
    }
    expect(groups("win32").map(([name]) => name)).toEqual(groups("linux").map(([name]) => name));
  });

  // Each `vp run` boots Vitest per task, so every behaviour is its own test with its own time budget.
  const withFixture = async (
    body: (fixture: {
      directory: string;
      runtimeEnv: NodeJS.ProcessEnv;
      write: (file: string, content: string) => Promise<void>;
      run: (files?: Array<string>, uncached?: Array<string>) => Promise<number | null>;
      /** Runs the groups as check:changed does. */
      runChanged: (files: Array<string>, env: NodeJS.ProcessEnv) => Promise<number | null>;
      cli: (...args: Array<string>) => Promise<NodeChildProcess.SpawnSyncReturns<string>>;
      packageTest: (
        cwd: string,
        ...args: Array<string>
      ) => NodeChildProcess.SpawnSyncReturns<string>;
      runGroup: (cwd: string, ...args: Array<string>) => NodeChildProcess.SpawnSyncReturns<string>;
      readLastSummary: () => Promise<string>;
      hits: () => Promise<number>;
      git: (...args: Array<string>) => string;
    }) => Promise<void>,
  ) => {
    const directory = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(tracedTempDir(), "cached-tests-")),
    );
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const write = (file: string, content: string) =>
      NodeFSP.writeFile(NodePath.join(directory, file), content);
    // A fixture's own test groups must not write into the report files of the Windows job around them.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(?:GIT|T3_CI)_/i.test(key)),
    );
    const runtimeEnv: NodeJS.ProcessEnv = {
      JS_RUNTIME_NAME: undefined,
      JS_RUNTIME_VERSION: undefined,
      NODE_PACKAGE_MANAGER: undefined,
    };
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, {
        cwd: directory,
        encoding: "utf8",
        env,
      });
    const subprocess = (cwd: string, args: Array<string>) =>
      NodeChildProcess.spawnSync(process.execPath, args, {
        cwd,
        encoding: "utf8",
        env: {
          ...env,
          ...runtimeEnv,
          // Each command must initialize Vitest's environment before loading the package config.
          TEST: undefined,
          VITEST: undefined,
          NODE_ENV: undefined,
          NODE_OPTIONS: "",
          VP_REMOTE_CACHE: "off",
          VITE_CACHE_PATH: NodePath.join(directory, "cache"),
          PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
        },
        // Cap a single hung subprocess while giving loaded hosts headroom.
        timeout: isWindowsHost ? 120_000 : 50_000,
      });
    const packageTest = (cwd: string, ...args: Array<string>) =>
      subprocess(NodePath.join(directory, cwd), [
        NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")),
        "test",
        "run",
        ...args,
      ]);
    const runGroup = (cwd: string, ...args: Array<string>) =>
      subprocess(NodePath.join(directory, cwd), [
        NodePath.join(directory, "scripts/lib/run-cached-test-group.ts"),
        ...args,
      ]);
    const cli = async (...args: Array<string>) => {
      const scripts = NodePath.join(directory, "scripts");
      for (const name of ["test-cached.ts", "check-changed-command.ts"]) {
        await NodeFSP.copyFile(NodePath.join(root, "scripts", name), NodePath.join(scripts, name));
      }
      await write(".gitignore", "node_modules/\ncache/\nscripts/\n.github/\n");
      return subprocess(directory, [NodePath.join(scripts, "test-cached.ts"), ...args]);
    };
    const runTestCache = (requestEnv: NodeJS.ProcessEnv) =>
      new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...env,
              ...requestEnv,
              NODE_OPTIONS: requestEnv.NODE_OPTIONS ?? "",
              VP_REMOTE_CACHE: "off",
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${requestEnv.PATH ?? process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    const run = (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) =>
      runTestCache({ T3_CACHED_TESTS: JSON.stringify({ files, groupSize: 1, uncached }) });
    const runChanged = async (files: Array<string>, changedEnv: NodeJS.ProcessEnv) => {
      const request = NodePath.join(directory, "request.json");
      await NodeFSP.writeFile(request, JSON.stringify({ files, groupSize: 1 }));
      const cache = NodePath.join(directory, "cache");
      return runTestCache({
        ...changedEnv,
        ...changedTestRequestEnv(
          request,
          "runtime",
          1,
          cache,
          "checkout-state",
          "head",
          "install",
          { ...env, ...changedEnv },
        ),
      });
    };
    const readLastSummary = async () => {
      const cacheRoot = NodePath.join(directory, "cache");
      const entries = await NodeFSP.readdir(cacheRoot, { withFileTypes: true });
      const candidates: Array<{ file: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const summaryPath = NodePath.join(cacheRoot, entry.name, "last-summary.json");
        try {
          const stat = await NodeFSP.stat(summaryPath);
          candidates.push({ file: summaryPath, mtimeMs: stat.mtimeMs });
        } catch {
          // Ignore cache subdirectories without a run summary.
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const latest = candidates[0];
      if (!latest) {
        throw new Error(`No last-summary.json found under ${cacheRoot}`);
      }
      return NodeFSP.readFile(latest.file, "utf8");
    };
    const hits = async () => {
      const value: { tasks: Array<{ result: Record<string, unknown> }> } = JSON.parse(
        await readLastSummary(),
      );
      return value.tasks.filter((task) => "CacheHit" in task.result).length;
    };
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      const lib = NodePath.join(directory, "scripts", "lib");
      await NodeFSP.mkdir(lib, { recursive: true });
      for (const file of [
        "run-cached-test-group.ts",
        "windows-stall.ts",
        "cached-vitest-options.ts",
        "cached-tests.ts",
        "server-test-durations.ts",
        "test-groups.ts",
        "sharded-tests.ts",
        "command-line.ts",
        "vitest-discovery-env.ts",
      ]) {
        await NodeFSP.copyFile(NodePath.join(import.meta.dirname, file), NodePath.join(lib, file));
      }
      const github = NodePath.join(directory, ".github", "scripts");
      await NodeFSP.mkdir(github, { recursive: true });
      for (const file of ["git-history.cjs", "git-limits.cjs", "check-test-failures.cjs"]) {
        await NodeFSP.copyFile(
          NodePath.join(root, ".github/scripts", file),
          NodePath.join(github, file),
        );
      }
      await NodeFSP.symlink(
        await NodeFSP.realpath(NodePath.join(root, "node_modules/vite-plus")),
        NodePath.join(directory, "node_modules/vite-plus"),
        "junction",
      );
      await write("package.json", '{"type":"module"}');
      await write(
        "vite.config.ts",
        `import {cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS, import.meta.dirname)},test:{include:["*.test.ts","*/*.test.ts"]}};`,
      );
      await write(
        "a.test.ts",
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await write(
        "b.test.ts",
        'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
      );
      await write("fixture.txt", "hello");
      git("init", "--quiet");
      await body({
        directory,
        runtimeEnv,
        write,
        run,
        runChanged,
        cli,
        packageTest,
        runGroup,
        readLastSummary,
        hits,
        git,
      });
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  };

  it("dispatches a dash-prefixed test path as the only Vitest filter", () =>
    withFixture(async ({ write, cli }) => {
      await write("other--literal-path.test.ts", 'throw new Error("Unselected sibling was run");');
      await write(
        "--literal-path.test.ts",
        'import {test} from "vite-plus/test"; test("selected", () => {});',
      );
      const result = await cli("--", "--", "--literal-path.test.ts");
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }));

  it("selects a path and applies its cache exception using the filesystem's case rules", () =>
    withFixture(async ({ directory, write, cli, readLastSummary }) => {
      await write(
        "Choice.test.ts",
        'import {test} from "vite-plus/test"; test("first spelling", () => {});',
      );
      const alternate = "CHOICE.TEST.TS";
      const caseInsensitive = await NodeFSP.access(NodePath.join(directory, alternate)).then(
        () => true,
        () => false,
      );
      if (!caseInsensitive) {
        await write(
          "choice.test.ts",
          'throw new Error("Distinct case-sensitive sibling was run");',
        );
      }
      const selected = caseInsensitive ? alternate : "Choice.test.ts";
      const result = await cli("--uncached", selected, selected);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const summary = await readLastSummary();
      const tasks = JSON.parse(summary).tasks as Array<{
        task_name: string;
        result: Record<string, unknown>;
      }>;
      const fileTasks = tasks.filter(
        (task) =>
          task.task_name.includes("test-cache:") && !task.task_name.endsWith("test-cache:run"),
      );
      expect(fileTasks).toHaveLength(1);
      expect(fileTasks[0]!.result).toMatchObject({ Spawned: { cache_status: "Disabled" } });
    }));

  it("selects an unrelated test after a tracked directory is replaced with a file", () =>
    withFixture(async ({ directory, write, cli, git }) => {
      const replaced = NodePath.join(directory, "replaced");
      await NodeFSP.mkdir(replaced);
      await write("replaced/stale.test.ts", "");
      git("add", "--", "replaced/stale.test.ts");
      await NodeFSP.rm(replaced, { recursive: true });
      await write("replaced", "regular file");

      const report = NodePath.join(directory, "selected.json");
      const result = await cli("--report", report, "b.test.ts");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(await NodeFSP.readFile(report, "utf8")).files).toEqual(["b.test.ts"]);
    }));

  it("selects tracked and new tests across a case-only directory rename", () =>
    withFixture(async ({ directory, write, cli, git }) => {
      const tracked = "Tracked.test.ts";
      const added = "New.test.ts";
      const passing = 'import {test} from "vite-plus/test"; test("selected", () => {});';
      await NodeFSP.mkdir(NodePath.join(directory, "Alias"));
      await write("Alias/" + tracked, passing);
      git("add", "--", "Alias/" + tracked);
      const insensitive = await NodeFSP.access(NodePath.join(directory, "alias")).then(
        () => true,
        () => false,
      );
      if (insensitive) {
        await NodeFSP.rename(
          NodePath.join(directory, "Alias"),
          NodePath.join(directory, "between"),
        );
        await NodeFSP.rename(
          NodePath.join(directory, "between"),
          NodePath.join(directory, "alias"),
        );
      } else {
        await NodeFSP.mkdir(NodePath.join(directory, "alias"));
      }
      await write("alias/" + added, passing);
      await NodeFSP.mkdir(NodePath.join(directory, "Aliases"));
      await write("Aliases/Extra.test.ts", 'throw new Error("Adjacent directory was run");');
      for (const spelling of ["Alias", "alias"]) {
        const report = NodePath.join(directory, "selected.json");
        const result = await cli("--report", report, spelling);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        const files: string[] = JSON.parse(await NodeFSP.readFile(report, "utf8")).files;
        const expected = insensitive
          ? ["alias/" + added, "alias/" + tracked]
          : [spelling === "Alias" ? "Alias/" + tracked : "alias/" + added];
        expect(files.sort()).toEqual(expected.sort());
      }
    }));

  it("runs an exact group through the package's configured Vitest project", () =>
    withFixture(async ({ directory, write, cli, packageTest }) => {
      await NodeFSP.mkdir(NodePath.join(directory, "pkg"));
      await write(
        "pkg/package.json",
        JSON.stringify({
          type: "module",
          scripts: {
            test: "vp test run --config ./group.vite.ts --project selected --reporter=verbose",
          },
        }),
      );
      await write(
        "pkg/group.vite.ts",
        `export default {test:{projects:[
        "./vitest.selected.config.ts",
        {test:{name:"other",include:["*.test.ts"],env:{GROUP_PROJECT:"other"}}}
      ]}};`,
      );
      await write(
        "pkg/vitest.selected.config.ts",
        'export default {test:{name:"selected",include:["*.test.ts"],env:{GROUP_PROJECT:"selected"}}};',
      );
      const test =
        'import {test,expect} from "vite-plus/test"; import {writeFileSync} from "node:fs"; test("project",()=>{expect(process.env.GROUP_PROJECT).toBe("selected"); writeFileSync(import.meta.filename+".ran","selected");});';
      await write("pkg/First.test.ts", test);
      await write("pkg/Second.test.ts", test);
      await write("pkg/OtherFirst.test.ts", 'throw new Error("Unselected sibling was run");');
      const ordinary = packageTest(
        "pkg",
        "--config",
        "./group.vite.ts",
        "--project",
        "selected",
        "./Second.test.ts",
      );
      expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
      const marker = NodePath.join(directory, "pkg", "Second.test.ts.ran");
      expect(await NodeFSP.readFile(marker, "utf8")).toBe("selected");
      await NodeFSP.unlink(marker);
      const result = await cli("--group-size", "2", "pkg/First.test.ts", "pkg/Second.test.ts");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      for (const name of ["First", "Second"]) {
        expect(
          await NodeFSP.readFile(NodePath.join(directory, "pkg", name + ".test.ts.ran"), "utf8"),
        ).toBe("selected");
      }
    }));

  it("loads the package config with TEST set and never caches the selected test's failure", () =>
    withTestPackage("vp test run --passWithNoTests", async ({ write, cli, packageTest, hits }) => {
      await write(
        "pkg/vite.config.ts",
        'export default { test: { include: process.env.TEST === "true" ? ["*.test.ts"] : [] } };',
      );
      await write(
        "pkg/Selected.test.ts",
        'import { test } from "vite-plus/test"; test("selected", () => { throw new Error("selected test ran and failed"); });',
      );

      const ordinary = packageTest("pkg", "--passWithNoTests", "./Selected.test.ts");
      expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(1);
      expect(ordinary.stdout + ordinary.stderr).toContain("selected test ran and failed");

      const first = await cli("pkg/Selected.test.ts");
      const repeated = await cli("pkg/Selected.test.ts");
      expect(await hits()).toBe(0);
      for (const result of [first, repeated]) {
        expect(result.status, result.stdout + result.stderr).toBe(ordinary.status);
        expect(result.stdout + result.stderr).toContain("selected test ran and failed");
      }
    }));

  it("rejects a cache group member the package config excludes, which check:changed passes", () =>
    withTestPackage("vp test run --passWithNoTests", async (fixture) => {
      const { directory, write, cli, packageTest, runGroup } = fixture;
      await write(
        "pkg/vite.config.ts",
        'export default { test: { include: ["Included.test.ts"] } };',
      );
      await write(
        "pkg/Included.test.ts",
        'import { test } from "vite-plus/test"; test("included", () => {});',
      );
      await write("pkg/Excluded.test.ts", 'throw new Error("unexpected excluded test execution");');

      const ordinary = packageTest(
        "pkg",
        "--passWithNoTests",
        "--reporter=json",
        "--outputFile=ordinary.json",
        "./Included.test.ts",
        "./Excluded.test.ts",
      );
      expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
      const report = JSON.parse(
        await NodeFSP.readFile(NodePath.join(directory, "pkg/ordinary.json"), "utf8"),
      );
      expect(
        report.testResults.map((suite: { name: string }) => NodePath.basename(suite.name)),
      ).toEqual(["Included.test.ts"]);

      const result = await cli("--group-size", "2", "pkg/Included.test.ts", "pkg/Excluded.test.ts");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout + result.stderr).toContain("Excluded.test.ts");
      expect(result.stdout + result.stderr).not.toContain("unexpected excluded test execution");

      // The way check:changed runs a group, which may hold only excluded files.
      for (const files of [["./Included.test.ts", "./Excluded.test.ts"], ["./Excluded.test.ts"]]) {
        const changed = runGroup("pkg", "--allow-excluded", ...files, "--", "--passWithNoTests");
        expect(changed.status, changed.stdout + changed.stderr).toBe(0);
        expect(changed.stdout + changed.stderr).not.toContain("unexpected excluded test execution");
      }
      const failing = runGroup("pkg", "--allow-excluded", "./Excluded.test.ts", "--");
      expect(failing.status, failing.stdout + failing.stderr).toBe(1);

      // The way a Windows job runs the files it names.
      await write("pkg/Included.test.ts", recordExecution);
      const named = runGroup(
        "pkg",
        "--require-all",
        "./Included.test.ts",
        "./Excluded.test.ts",
        "--",
      );
      expect(named.status, named.stdout + named.stderr).toBe(1);
      expect(named.stderr).toContain("Vitest did not discover: pkg/Excluded.test.ts");
      expect(await executionReceipt(directory, "Included.test.ts")).toBe("ran");
    }));

  it("keeps a final failure when the group hits its limit in the next test", () =>
    withTestPackage("vp test run", async ({ write, runGroup }) => {
      await write(
        "pkg/vite.config.ts",
        `export default { test: { pool: "threads", reporters: [{
        onTestCaseReady(test) {
          if (test.name === "blocked") setTimeout(() => process.kill(process.pid, "SIGKILL"), 100);
        }
      }] } };`,
      );
      await write(
        "pkg/Selected.test.ts",
        `
        import { test } from "vite-plus/test";
        let tries = 0;
        test("recovers", { retry: 1 }, () => { if (!tries++) throw Error("retry"); });
        test("broken", { retry: 1 }, () => { throw Error("failure"); });
        test("blocked", () => new Promise(() => {}));
      `,
      );
      const result = runGroup("pkg", "--require-all", "./Selected.test.ts", "--");
      expect(result.error).toBeUndefined();
      expect(result.signal ?? result.status, result.stderr).toBe(isWindowsHost ? 1 : "SIGKILL");
      expect(result.stdout.match(/__T3_TEST_FAILURE__=.*/g)).toEqual([
        '__T3_TEST_FAILURE__={"file":"pkg/Selected.test.ts","name":"broken"}',
      ]);
    }));

  it("keeps the failure of a hook or a file when the group hits its limit after it", () =>
    withTestPackage("vp test run", async ({ write, runGroup }) => {
      await write(
        "pkg/vite.config.ts",
        `const waiting = new Set(["Broken.test.ts", "blocked"]);
        const saw = (name) => {
          if (waiting.delete(name) && !waiting.size)
            setTimeout(() => process.kill(process.pid, "SIGKILL"), 100);
        };
        export default { test: { pool: "threads", maxWorkers: 2, reporters: [{
          onTestCaseReady: (test) => saw(test.name),
          onTestModuleEnd: (module) => saw(module.moduleId.split("/").at(-1)),
        }] } };`,
      );
      await write(
        "pkg/Broken.test.ts",
        `import { afterAll, test } from "vite-plus/test";
        process.stdout.write("an unfinished line");
        afterAll(() => { throw Error("file hook"); });
        test("passes", () => {});`,
      );
      await write(
        "pkg/Blocked.test.ts",
        `import { beforeAll, describe, test } from "vite-plus/test";
        describe("suite", () => {
          beforeAll(() => { throw Error("suite hook"); });
          test("skipped", () => {});
        });
        test("blocked", () => new Promise(() => {}));`,
      );
      const files = ["./Broken.test.ts", "./Blocked.test.ts"];
      const result = runGroup("pkg", "--require-all", ...files, "--");
      expect(result.error).toBeUndefined();
      expect(result.signal ?? result.status, result.stderr).toBe(isWindowsHost ? 1 : "SIGKILL");
      expect(result.stdout.match(/^__T3_TEST_FAILURE__=.*/gm)?.toSorted()).toEqual([
        '__T3_TEST_FAILURE__={"file":"pkg/Blocked.test.ts","name":"suite"}',
        '__T3_TEST_FAILURE__={"file":"pkg/Broken.test.ts","name":"(file)"}',
      ]);
    }));

  it("names a file that fails without a failed test once", () =>
    withTestPackage("vp test run", async ({ write, runGroup }) => {
      await write("pkg/Broken.test.ts", 'throw Error("import");');
      const result = runGroup("pkg", "--require-all", "./Broken.test.ts", "--");
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout.match(/__T3_TEST_FAILURE__=.*/g)).toEqual([
        '__T3_TEST_FAILURE__={"file":"pkg/Broken.test.ts","name":"(file)"}',
      ]);
    }));

  const needsItsOrder = (options = "") => `import { describe, expect, it } from "vite-plus/test";
    let opened = false;
    describe("session"${options}, () => {
      it("opens", () => { opened = true; });
      it("needs it open", () => expect(opened).toBe(true));
    });`;

  it("fails a test that needs the one before it in random order, with the command that repeats it", () =>
    withTestPackage("vp test run --passWithNoTests", async (fixture) => {
      const { write, runGroup, runtimeEnv, directory } = fixture;
      enableWindowsDiagnostics(runtimeEnv, directory);
      const file = "./Ordered $1.test.ts";
      // Vitest colours its report when the run around this one does.
      const plain = ({ status, stdout, stderr }: ReturnType<typeof runGroup>) => ({
        status,
        output: NodeUtil.stripVTControlCharacters(stdout + stderr),
      });
      const inOrder = (...flags: Array<string>) =>
        plain(runGroup("pkg", "--allow-excluded", ...flags, file, "--", "--passWithNoTests"));
      await write(`pkg/${file}`, needsItsOrder());
      await write(`pkg/${file}x`, needsItsOrder().replace("session", "another file"));

      const fileOrder = inOrder();
      expect(fileOrder.status, fileOrder.output).toBe(0);
      expect(fileOrder.output).not.toContain("random order");

      const { status, output } = inOrder("--any-order");
      expect(status, output).toBe(1);
      expect(output).toContain("session > needs it open");
      const [atStart, atEnd] = output.match(/(?<=^Tests in random order: |^ {2})cd pkg && .+$/gm)!;
      expect(atEnd).toBe(atStart);

      const words = Array.from(
        atStart!.matchAll(/'([^']*)'|\S+/g),
        ([word, quoted]) => quoted ?? word,
      );
      const runner = ["cd", "pkg", "&&", "node", "../scripts/lib/run-cached-test-group.ts"];
      expect(words.slice(0, runner.length)).toEqual(runner);
      const repeated = plain(runGroup("pkg", ...words.slice(runner.length)));
      expect(repeated.status, repeated.output).toBe(1);
      expect(repeated.output).toContain("session > needs it open");
      expect(repeated.output).not.toContain("another file");

      await write(`pkg/${file}`, needsItsOrder(", { shuffle: false }"));
      const marked = inOrder("--any-order");
      expect(marked.status, marked.output).toBe(0);
      const ordered = testGroupTask(["pkg/Ordered $1.test.ts"]);
      const shuffled = testGroupTask(["--any-order", "pkg/Ordered $1.test.ts"]);
      expect(await windowsAttempts(directory)).toMatchObject([
        { group: ordered, attempt: 1 },
        { group: shuffled, attempt: 1 },
        { group: shuffled, attempt: 1 },
      ]);
    }));

  function enableWindowsDiagnostics(runtimeEnv: NodeJS.ProcessEnv, directory: string) {
    runtimeEnv.T3_CI_WINDOWS_JOB_START = String(Date.UTC(2026, 11, 11, 17));
    runtimeEnv.T3_CI_WINDOWS_OUTLIERS = NodePath.join(directory, "outliers.jsonl");
  }

  async function windowsAttempts(directory: string) {
    const records = await NodeFSP.readFile(
      NodePath.join(directory, "attempts.jsonl"),
      "utf8",
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return records
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
  }

  it("runs a cached group with Windows workflow diagnostics in a minimal checkout", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      enableWindowsDiagnostics(runtimeEnv, directory);
      await write(
        "pkg/vite.config.ts",
        'export default { test: { include: ["Selected.test.ts"] } };',
      );
      await write("pkg/Selected.test.ts", recordExecution);
      await write("pkg/Excluded.test.ts", 'throw new Error("never run");');

      const result = runGroup(
        "pkg",
        "--allow-excluded",
        "./Selected.test.ts",
        "./Excluded.test.ts",
        "--",
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await executionReceipt(directory, "Selected.test.ts")).toBe("ran");
      expect(await windowsAttempts(directory)).toEqual([
        {
          version: 1,
          group: testGroupTask(["pkg/Selected.test.ts", "pkg/Excluded.test.ts"]),
          attempt: 1,
          selected: 2,
          discovered: 1,
          excluded: 1,
          observed: 1,
          unstarted: 0,
          outcome: "passed",
        },
      ]);
    }));

  it("keeps a test group's result when the Windows evidence directory is unavailable", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      enableWindowsDiagnostics(runtimeEnv, NodePath.join(directory, "missing"));
      await write("pkg/Selected.test.ts", recordExecution);
      const result = runGroup("pkg", "--require-all", "./Selected.test.ts", "--");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stderr).toContain("Windows diagnostics could not record test coverage");
      expect(await executionReceipt(directory, "Selected.test.ts")).toBe("ran");
    }));

  it("does not tell the tests of a retried group that they are the retry", () =>
    withTestPackage("vp test run", async ({ runtimeEnv, write, runGroup }) => {
      runtimeEnv.T3_TEST_WORKER_RETRY = "1";
      runtimeEnv.T3_TEST_WORKER_RETRY_GROUP = testGroupTask(["pkg/Selected.test.ts"]);
      await write(
        "pkg/Selected.test.ts",
        `import { expect, it } from "vite-plus/test";
        it("starts another runner", () => {
          expect(process.env.T3_TEST_WORKER_RETRY).toBeUndefined();
          expect(process.env.T3_TEST_WORKER_RETRY_GROUP).toBeUndefined();
        });`,
      );

      const result = runGroup("pkg", "--allow-excluded", "./Selected.test.ts", "--");
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }));

  // Vitest gives a worker or a browser page a minute to start. This config ends that minute at once for the
  // files of project "late", which start only after Prompt.test.ts ran.
  const lateStart = (late: string, lateRuns: number, root = "{}") => `
    import {appendFileSync, existsSync, readFileSync} from "node:fs";
    import {playwright} from "vite-plus/test/browser-playwright";
    const runs = existsSync("late-runs.txt") ? readFileSync("late-runs.txt", "utf8").length : 0;
    appendFileSync("late-runs.txt", "x");
    const isLate = runs < ${lateRuns};
    globalThis.setTimeout = new Proxy(setTimeout, {
      apply: (start, self, [callback, ms, ...args]) =>
        start.call(self, callback, isLate && ms === 60_000 && existsSync("runs.txt") ? 1 : ms, ...args),
    });
    const late = isLate ? ${late} : {};
    export default {test: {...${root}, projects: [
      {test: {name: "prompt", include: ["Prompt.test.ts"], sequence: {groupOrder: 0}}},
      {test: {name: "late", include: ["Late*.test.ts"], sequence: {groupOrder: 1}, ...late}},
    ]}};`;
  const latePage = `{browser: {enabled: true, headless: true, screenshotFailures: false,
    instances: [{browser: "chromium"}],
    provider: {...playwright(), providerFactory: () => ({
      name: "playwright", supportsParallelism: true, getCommandsContext: () => ({}),
      close: async () => {}, openPage: async () => {},
    })},
  }}`;
  const lateFiles = ["./Late1.test.ts", "./Late2.test.ts", "./Prompt.test.ts"];
  const writeLateFiles = async (write: (file: string, content: string) => Promise<void>) => {
    for (const file of lateFiles) {
      await write(
        `pkg/${file}`,
        `import {test} from "vite-plus/test"; import {appendFileSync} from "node:fs";
        test("runs", () => appendFileSync("runs.txt", "${file} "));`,
      );
    }
  };
  const startedFiles = async (directory: string) =>
    (await NodeFSP.readFile(NodePath.join(directory, "pkg/runs.txt"), "utf8"))
      .split(" ")
      .filter(Boolean)
      .toSorted();
  const groupRuns = async (directory: string) =>
    (await NodeFSP.readFile(NodePath.join(directory, "pkg/late-runs.txt"), "utf8")).length;
  /** A reporter that stops the run as a key press in Vitest's terminal does. */
  const cancelledAtFailure = `{reporters: ["default", {
    onInit(vitest) { this.vitest = vitest; },
    onTestCaseResult(test) {
      if (test.result().state === "failed") void this.vitest.cancelCurrentRun("keyboard-input");
    },
  }]}`;
  /** Whether the group told that each of its files came to a result. */
  const reachedEnd = (result: { readonly stdout: string }) =>
    result.stdout.includes(GROUP_TIME_MARKER);

  // check:changed passes a mode. test:cached and the render budget pass none.
  it.each([
    { start: "worker", mode: ["--allow-excluded"], inWindowsJob: true, late: "{}" },
    { start: "worker", mode: ["--allow-excluded"], inWindowsJob: false, late: "{}" },
    { start: "worker", mode: ["--require-all"], inWindowsJob: false, late: "{}" },
    { start: "worker", mode: [], inWindowsJob: false, late: "{}" },
    { start: "browser page", mode: ["--allow-excluded"], inWindowsJob: false, late: latePage },
    { start: "browser page", mode: [], inWindowsJob: false, late: latePage },
  ])(
    "runs files again when no $start started them in time (mode $mode, Windows job: $inWindowsJob)",
    ({ mode, inWindowsJob, late }) =>
      withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
        const receipt = NodePath.join(directory, "receipt.txt");
        if (inWindowsJob) {
          runtimeEnv.T3_CI_WINDOWS_RECEIPT = receipt;
          runtimeEnv.T3_TEST_WORKER_RETRY_GROUP = testGroupTask(["pkg/Unrelated.test.ts"]);
          enableWindowsDiagnostics(runtimeEnv, directory);
        }
        await write("pkg/vite.config.ts", lateStart(late, 1));
        await writeLateFiles(write);

        const result = runGroup("pkg", ...mode, ...lateFiles, "--");
        expect(result.status, result.stdout + result.stderr).toBe(0);
        // The file that did start is not run twice.
        expect(await startedFiles(directory)).toEqual(lateFiles);
        const files = lateFiles.map((file) => NodePath.posix.join("pkg", file));
        if (inWindowsJob) {
          const attempts = await windowsAttempts(directory);
          const group = testGroupTask(files);
          expect(attempts).toEqual([
            {
              version: 1,
              group,
              attempt: 1,
              selected: 3,
              discovered: 3,
              excluded: 0,
              observed: 1,
              unstarted: 2,
              outcome: "worker-start-failed",
            },
            {
              version: 1,
              group,
              attempt: 2,
              selected: 2,
              discovered: 2,
              excluded: 0,
              observed: 2,
              unstarted: 0,
              outcome: "passed",
            },
          ]);
        }
        const markers = (marker: string) =>
          result.stdout.split(/\r?\n/).flatMap((line) => {
            const [before, payload] = line.split(marker);
            return before === "" && payload !== undefined ? [JSON.parse(payload)] : [];
          });
        const retried = ["pkg/Late1.test.ts", "pkg/Late2.test.ts"];
        expect(markers(RETRIED_TEST_MARKER).toSorted()).toEqual(retried);
        // check:changed takes a file's least covered result, and only a mode asks for results.
        expect(markers(TEST_FILES_MARKER)).toEqual(
          mode.length === 0
            ? []
            : [
                { "pkg/Late1.test.ts": "passed", "pkg/Late2.test.ts": "passed" },
                { "pkg/Prompt.test.ts": "passed" },
              ],
        );
        expect(markers(GROUP_TIME_MARKER)).toEqual(
          mode.length === 0 ? [] : [{ files, ms: expect.any(Number) }],
        );
        expect(result.stdout.split(/\r?\n/)).not.toContain("undefined");
        const observed = await NodeFSP.readFile(receipt, "utf8").catch(() => "");
        expect(
          observed
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line).name)
            .toSorted(),
        ).toEqual(inWindowsJob ? retried : []);
      }),
  );

  it.each([
    { start: "worker", late: "{}" },
    { start: "browser page", late: latePage },
  ])("runs a group again when no $start started any of its files in time", ({ late }) =>
    withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
      await write("pkg/vite.config.ts", lateStart(late, 1));
      await writeLateFiles(write);
      await write("pkg/runs.txt", "");

      const files = lateFiles.slice(0, 2);
      const result = runGroup("pkg", "--allow-excluded", ...files, "--");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await startedFiles(directory)).toEqual(files);
      expect(result.stdout).toContain(RETRIED_TEST_MARKER);
    }),
  );

  it("keeps the random order of a file that runs again", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      enableWindowsDiagnostics(runtimeEnv, directory);
      await write("pkg/vite.config.ts", lateStart("{}", 1));
      await write("pkg/runs.txt", "");
      const file = "./Late1.test.ts";
      await write(`pkg/${file}`, needsItsOrder());

      const result = runGroup("pkg", "--allow-excluded", "--any-order", file, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain(`${RETRIED_TEST_MARKER}"pkg/Late1.test.ts"`);
      expect(result.stdout + result.stderr).toContain("needs it open");
      expect(await groupRuns(directory)).toBe(2);
      const group = testGroupTask(["--any-order", "pkg/Late1.test.ts"]);
      expect(await windowsAttempts(directory)).toMatchObject([
        { group, attempt: 1, outcome: "worker-start-failed" },
        { group, attempt: 2, outcome: "failed" },
      ]);
      expect(reachedEnd(result)).toBe(true);
    }));

  it("rejects a retry that exits with zero before confirming completion", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      enableWindowsDiagnostics(runtimeEnv, directory);
      const receipt = NodePath.join(directory, "receipt.txt");
      runtimeEnv.T3_CI_WINDOWS_RECEIPT = receipt;
      await write("receipt.txt", "");
      await write("pkg/vite.config.ts", lateStart("{}", 1) + "\nif (runs === 1) process.exit(0);");
      await writeLateFiles(write);

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(await groupRuns(directory)).toBe(2);
      expect(await startedFiles(directory)).toEqual(["./Prompt.test.ts"]);
      expect(reachedEnd(result)).toBe(false);
      expect(await NodeFSP.readFile(receipt, "utf8")).toBe("");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("The second run exited without confirming completion.");
      expect(result.stdout).not.toContain(TEST_FILES_MARKER);
    }));

  it("runs an unstarted file no more than twice", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      enableWindowsDiagnostics(runtimeEnv, directory);
      await write("pkg/vite.config.ts", lateStart("{}", 3));
      await writeLateFiles(write);

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain(RETRIED_TEST_MARKER);
      expect(reachedEnd(result)).toBe(false);
      expect(await groupRuns(directory)).toBe(2);
      const group = testGroupTask(lateFiles.map((file) => NodePath.posix.join("pkg", file)));
      expect(await windowsAttempts(directory)).toMatchObject([
        { group, attempt: 1, unstarted: 2, outcome: "worker-start-failed" },
        { group, attempt: 2, unstarted: 2, outcome: "worker-start-failed" },
      ]);
    }));

  it.each([
    { ending: "a second run that something kills", late: 1, ends: "process.ppid" },
    { ending: "a run whose worker is killed", late: 0, ends: "process.pid" },
  ])("tells of no end after $ending", ({ late, ends }) =>
    withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
      await write("pkg/vite.config.ts", lateStart("{}", late));
      await writeLateFiles(write);
      await write(
        "pkg/Late1.test.ts",
        `import {test} from "vite-plus/test";
        test("stops", async () => { process.kill(${ends}, "SIGKILL"); await new Promise(() => {}); });`,
      );

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(await groupRuns(directory)).toBe(1 + late);
      expect(reachedEnd(result)).toBe(false);
    }),
  );

  it.each([
    { how: "as its config says", late: 0, root: "{bail: 1, fileParallelism: false}" },
    { how: "as its config says", late: 1, root: "{bail: 1, fileParallelism: false}" },
    { how: "by hand", late: 0, root: cancelledAtFailure },
    { how: "by hand", late: 1, root: cancelledAtFailure },
  ])(
    "tells of no end when Vitest was stopped at a first failure $how (second run: $late)",
    ({ late, root }) =>
      withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
        await write("pkg/vite.config.ts", lateStart("{}", late, root));
        await writeLateFiles(write);
        await write(
          "pkg/Late1.test.ts",
          `import {expect, test} from "vite-plus/test"; test("fails", () => expect(1).toBe(2));`,
        );

        const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toContain("expected 1 to be 2");
        expect(await groupRuns(directory)).toBe(1 + late);
        expect(reachedEnd(result)).toBe(false);
      }),
  );

  it("names the files of a second run that fails", () =>
    withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
      await write("pkg/vite.config.ts", lateStart("{}", 1));
      await writeLateFiles(write);
      await write(
        "pkg/Late1.test.ts",
        `import {expect, test} from "vite-plus/test"; test("fails", () => expect(1).toBe(2));`,
      );

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain(`${RETRIED_TEST_MARKER}"pkg/Late1.test.ts"`);
      expect(result.stdout).toContain(`${RETRIED_TEST_MARKER}"pkg/Late2.test.ts"`);
      expect(reachedEnd(result)).toBe(true);
      expect(await groupRuns(directory)).toBe(2);
    }));

  it("names no file when the second run could not start, and says why", () =>
    withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
      await write(
        "pkg/vite.config.ts",
        `import childProcess from "node:child_process"; import {syncBuiltinESMExports} from "node:module";
        const {spawnSync} = childProcess;
        childProcess.spawnSync = (command, args, options) =>
          String(args?.[0]).endsWith("run-cached-test-group.ts")
            ? {status: null, error: new Error("spawn EAGAIN")}
            : spawnSync(command, args, options);
        syncBuiltinESMExports();
        ${lateStart("{}", 1)}`,
      );
      await writeLateFiles(write);

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(await groupRuns(directory)).toBe(1);
      expect(result.stdout).not.toContain(RETRIED_TEST_MARKER);
      expect(result.stderr).toContain("spawn EAGAIN");
      expect(reachedEnd(result)).toBe(false);
    }));

  it("runs no file again when the package config leaves out a file that has to run", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      enableWindowsDiagnostics(runtimeEnv, directory);
      await write("pkg/vite.config.ts", lateStart("{}", 1));
      await writeLateFiles(write);
      await write("pkg/Extra.test.ts", recordExecution);

      const result = runGroup("pkg", "--require-all", ...lateFiles, "./Extra.test.ts", "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("Vitest did not discover: pkg/Extra.test.ts");
      expect(result.stdout).not.toContain(RETRIED_TEST_MARKER);
      expect(await groupRuns(directory)).toBe(1);
      expect(await windowsAttempts(directory)).toMatchObject([
        { selected: 4, discovered: 3, excluded: 0, unstarted: 2, outcome: "failed" },
      ]);
    }));

  it("runs no file again when a test of its group failed", () =>
    withTestPackage("vp test run", async ({ directory, runtimeEnv, write, runGroup }) => {
      runtimeEnv.GITHUB_ACTIONS = "true";
      await write("pkg/vite.config.ts", lateStart("{}", 1));
      await writeLateFiles(write);
      await write(
        "pkg/Prompt.test.ts",
        `import {expect, test} from "vite-plus/test"; import {writeFileSync} from "node:fs";
        test("fails", () => { writeFileSync("runs.txt", "Prompt"); expect(1).toBe(2); });`,
      );

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("Timeout waiting for worker to respond");
      expect(result.stderr).toContain("not retried");
      // A Windows job's caller sees only what its annotations name.
      expect(result.stdout).toContain("::error::[vitest-pool]: Failed to start forks worker");
      expect(reachedEnd(result)).toBe(false);
      expect(await groupRuns(directory)).toBe(1);
    }));

  // A second run passes in each of these, so only what failed in the first one can fail the group.
  // Writes `failed-once.txt` and fails the run, the first time it is called.
  const failOnce = `() => {
    if (existsSync("failed-once.txt")) return;
    appendFileSync("failed-once.txt", "x");
    process.exitCode = 1;
  }`;
  it.each([
    { failure: "a global setup", root: `{globalSetup: ["./setup.mjs"]}` },
    { failure: "a global teardown", root: `{globalSetup: ["./teardown.mjs"]}` },
    {
      failure: "a reporter during the run",
      root: `{reporters: ["default", {onTestModuleEnd: ${failOnce}}]}`,
    },
    {
      failure: "a reporter at the end of the run",
      root: `{reporters: ["default", {onTestRunEnd: ${failOnce}}]}`,
    },
    {
      failure: "a coverage reporter",
      root: `{reporters: ["default", {onCoverage: ${failOnce}}],
        coverage: {enabled: true, provider: "custom", customProviderModule: "./coverage.mjs"}}`,
    },
    {
      failure: "a reporter that turns coverage on",
      root: `{reporters: ["default", {onInit: (vitest) => vitest.enableCoverage(),
        onCoverage: ${failOnce}}],
        coverage: {provider: "custom", customProviderModule: "./coverage.mjs"}}`,
    },
    {
      failure: "the project's handler for unhandled errors",
      root: `{onUnhandledError: ${failOnce}}`,
    },
  ])("runs no file again when $failure fails a run with an unstarted file", ({ root }) =>
    withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
      await write("pkg/vite.config.ts", lateStart("{}", 1, root));
      await write(
        "pkg/setup.mjs",
        `import {appendFileSync, existsSync} from "node:fs"; export default ${failOnce};`,
      );
      await write(
        "pkg/teardown.mjs",
        `import {existsSync, writeFileSync} from "node:fs";
        export default () => () => {
          if (existsSync("failed-once.txt")) return;
          writeFileSync("failed-once.txt", "x");
          throw new Error("left a process behind");
        };`,
      );
      await write(
        "pkg/coverage.mjs",
        `let context;
        export default {getProvider: () => ({
          name: "custom",
          initialize: (vitest) => { context = vitest; },
          resolveOptions: () => context.config.coverage,
          clean: () => {}, onAfterSuiteRun: () => {},
          generateCoverage: () => ({}), reportCoverage: () => {},
        })};`,
      );
      await writeLateFiles(write);

      const result = runGroup("pkg", "--allow-excluded", ...lateFiles, "--");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(await NodeFSP.readFile(NodePath.join(directory, "pkg/failed-once.txt"), "utf8")).toBe(
        "x",
      );
      expect(result.stderr).toContain("Timeout waiting for worker to respond");
      expect(result.stdout).not.toContain(RETRIED_TEST_MARKER);
      expect(await groupRuns(directory)).toBe(1);
    }),
  );

  const withTestPackage = (test: string, body: Parameters<typeof withFixture>[0]) =>
    withFixture(async (fixture) => {
      await NodeFSP.mkdir(NodePath.join(fixture.directory, "pkg"));
      await fixture.write(
        "pkg/package.json",
        JSON.stringify({ type: "module", scripts: { test } }),
      );
      await fixture.write("pkg/vite.config.ts", "export default {};");
      await body(fixture);
    });

  const recordExecution = `import {test} from "vite-plus/test";
    import {writeFileSync} from "node:fs";
    test("record execution", () => writeFileSync(import.meta.filename + ".ran", "ran"));`;
  const executionReceipt = (directory: string, file: string) =>
    NodeFSP.readFile(NodePath.join(directory, "pkg", file + ".ran"), "utf8");

  it.each([
    ["first", "second"],
    // These project names give Vitest's file tasks the same internal ID.
    ["Aa", "BB"],
  ])(
    "refuses to cache a file when only project %s ran and %s was skipped by the sequencer",
    (first, second) =>
      withTestPackage("vp test run --passWithNoTests", async ({ write, cli, hits }) => {
        await write(
          "pkg/vite.config.ts",
          `import {BaseSequencer} from "vite-plus/test/node";
        class FirstOnly extends BaseSequencer {
          sort(specs) { return specs.filter(spec => spec.project.name === ${JSON.stringify(first)}); }
        }
        export default {test:{sequence:{sequencer:FirstOnly},projects:[
          {test:{name:${JSON.stringify(first)},include:["*.test.ts"]}},
          {test:{name:${JSON.stringify(second)},include:["*.test.ts"]}}
        ]}};`,
        );
        await write("pkg/Shared.test.ts", recordExecution);
        for (const result of [await cli("pkg/Shared.test.ts"), await cli("pkg/Shared.test.ts")]) {
          expect(result.status, result.stdout + result.stderr).toBe(1);
          expect(result.stdout + result.stderr).toContain(
            "did not complete the requested test group",
          );
        }
        expect(await hits()).toBe(0);
      }),
  );

  it("caches completed projects with colliding task IDs when each completion can be identified", () =>
    withTestPackage(
      "vp test run --no-file-parallelism",
      async ({ directory, write, cli, hits }) => {
        await write(
          "pkg/vite.config.ts",
          `export default {test:{projects:[
        {test:{name:"Aa",sequence:{groupOrder:1}}},
        {test:{name:"BB",sequence:{groupOrder:2}}}
      ]}};`,
        );
        await write(
          "pkg/Shared.test.ts",
          'import {test} from "vite-plus/test"; import {writeFileSync} from "node:fs"; test("project", ({task}) => writeFileSync(task.file.projectName + ".ran", "ran"));',
        );
        const cold = await cli("pkg/Shared.test.ts");
        expect(cold.status, cold.stdout + cold.stderr).toBe(0);
        for (const name of ["Aa", "BB"])
          expect(await executionReceipt(directory, name)).toBe("ran");
        expect(await hits()).toBe(0);
        const repeat = await cli("pkg/Shared.test.ts");
        expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
        expect(await hits()).toBe(1);
      },
    ));

  it("applies both configured and command-line excludes before caching a requested file", () =>
    withTestPackage(
      "vp test run --passWithNoTests --exclude '**/CliExcluded.test.ts'",
      async ({ directory, write, cli }) => {
        await write(
          "pkg/vite.config.ts",
          'export default {test:{exclude:["**/ConfigExcluded.test.ts"]}};',
        );
        for (const file of ["ConfigExcluded.test.ts", "CliExcluded.test.ts"]) {
          await write("pkg/" + file, recordExecution);
          const result = await cli("pkg/" + file);
          expect(result.error).toBeUndefined();
          expect(result.status, result.stdout + result.stderr).toBe(1);
          await expect(executionReceipt(directory, file)).rejects.toMatchObject({ code: "ENOENT" });
        }
      },
    ));

  it("intersects package positional filters with the requested cached files", () =>
    withTestPackage("vp test run choice", async ({ directory, write, cli }) => {
      await write("pkg/choiceSelected.test.ts", recordExecution);
      await write("pkg/choiceSibling.test.ts", 'throw new Error("Unrequested package match ran");');
      await write("pkg/other.test.ts", recordExecution);

      const selected = await cli("pkg/choiceSelected.test.ts");
      expect(selected.status, selected.stdout + selected.stderr).toBe(0);
      expect(await executionReceipt(directory, "choiceSelected.test.ts")).toBe("ran");
      const outside = await cli("pkg/other.test.ts");
      expect(outside.error).toBeUndefined();
      expect(outside.status, outside.stdout + outside.stderr).toBe(1);
      await expect(executionReceipt(directory, "other.test.ts")).rejects.toMatchObject({
        code: "ENOENT",
      });
    }));

  it("keeps trailing package arguments out of Vitest's file filters", () =>
    withTestPackage(
      "vp test run First.test.ts -- Second.test.ts",
      async ({ directory, write, packageTest, cli, hits }) => {
        await write("pkg/First.test.ts", recordExecution);
        await write("pkg/Second.test.ts", recordExecution);
        const ordinary = packageTest("pkg", "First.test.ts", "--", "Second.test.ts");
        expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
        expect(await executionReceipt(directory, "First.test.ts")).toBe("ran");
        const outside = await cli("pkg/Second.test.ts");
        expect(outside.status, outside.stdout + outside.stderr).toBe(1);
        await expect(executionReceipt(directory, "Second.test.ts")).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await hits()).toBe(0);
      },
    ));

  it("validates package file-and-line filters before selecting one cache group", () =>
    withTestPackage(
      "vp test run First.test.ts:2 Second.test.ts:2",
      async ({ directory, write, packageTest, cli }) => {
        const test =
          'import {test} from "vite-plus/test"; import {writeFileSync} from "node:fs";\ntest("selected line", () => writeFileSync(import.meta.filename + ".ran", "ran"));\ntest("other line", () => { throw new Error("unselected line ran") });';
        for (const file of ["First.test.ts", "Second.test.ts"]) await write("pkg/" + file, test);
        const ordinary = packageTest("pkg", "First.test.ts:2", "Second.test.ts:2");
        expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
        for (const file of ["First.test.ts", "Second.test.ts"]) {
          expect(await executionReceipt(directory, file)).toBe("ran");
          await NodeFSP.unlink(NodePath.join(directory, "pkg", file + ".ran"));
        }
        const result = await cli("pkg/First.test.ts");
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(await executionReceipt(directory, "First.test.ts")).toBe("ran");
        await expect(executionReceipt(directory, "Second.test.ts")).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
    ));

  const runtimeConfigSource = `import {writeFileSync} from "node:fs";
        const {JS_RUNTIME_NAME, JS_RUNTIME_VERSION, NODE_PACKAGE_MANAGER} = process.env;
        writeFileSync("runtime.json", JSON.stringify([JS_RUNTIME_NAME, JS_RUNTIME_VERSION, NODE_PACKAGE_MANAGER]));
        const ready = NODE_PACKAGE_MANAGER !== undefined && process.env.TEST === "true" && process.env.VITEST === "true" && process.env.NODE_ENV === "test";
        export default {test:{include:ready ? ["*.test.ts"] : []}};`;

  it("loads the package config with the same runtime environment as vp test", () =>
    withTestPackage("vp test run", async ({ directory, write, packageTest, cli }) => {
      await write("pkg/vite.config.ts", runtimeConfigSource);
      await write("pkg/Selected.test.ts", recordExecution);
      const runtimeFile = NodePath.join(directory, "pkg/runtime.json");
      const ordinary = packageTest("pkg", "Selected.test.ts");
      expect(ordinary.status, ordinary.stdout + ordinary.stderr).toBe(0);
      const runtime = JSON.parse(await NodeFSP.readFile(runtimeFile, "utf8"));
      expect(runtime).toEqual(["node", expect.stringMatching(/^\d+\./), "vite-plus"]);
      await NodeFSP.unlink(runtimeFile);
      await NodeFSP.unlink(NodePath.join(directory, "pkg/Selected.test.ts.ran"));
      const result = await cli("pkg/Selected.test.ts");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(await NodeFSP.readFile(runtimeFile, "utf8"))).toEqual(runtime);
      expect(await executionReceipt(directory, "Selected.test.ts")).toBe("ran");
      const shardReport = NodePath.join(directory, "shard-report.json");
      const shard = await cli("--shard", "1/1", "pkg", "--report", shardReport);
      expect(shard.status, shard.stdout + shard.stderr).toBe(0);
      expect(JSON.parse(await NodeFSP.readFile(shardReport, "utf8")).files).toEqual([
        "pkg/Selected.test.ts",
      ]);
    }));

  it("passes overridden runtime environment variables into package config loading", () =>
    withTestPackage(
      "vp test run",
      async ({ directory, runtimeEnv, write, packageTest, cli, hits }) => {
        await write("pkg/vite.config.ts", runtimeConfigSource);
        await write("pkg/Selected.test.ts", recordExecution);
        const runtimeFile = NodePath.join(directory, "pkg/runtime.json");
        const initial = await cli("pkg/Selected.test.ts");
        expect(initial.status, initial.stdout + initial.stderr).toBe(0);
        runtimeEnv.JS_RUNTIME_NAME = "";
        runtimeEnv.JS_RUNTIME_VERSION = "custom version";
        runtimeEnv.NODE_PACKAGE_MANAGER = "custom manager";
        const overridden = packageTest("pkg", "Selected.test.ts");
        expect(overridden.status, overridden.stdout + overridden.stderr).toBe(0);
        const expected = JSON.parse(await NodeFSP.readFile(runtimeFile, "utf8"));
        expect(expected).toEqual(["", "custom version", "custom manager"]);
        await NodeFSP.unlink(runtimeFile);
        const changed = await cli("pkg/Selected.test.ts");
        expect(changed.status, changed.stdout + changed.stderr).toBe(0);
        expect(await hits()).toBe(0);
        expect(JSON.parse(await NodeFSP.readFile(runtimeFile, "utf8"))).toEqual(expected);
      },
    ));

  it("rejects an unknown nested Vitest option before running a cached test", () =>
    withTestPackage("vp test run --sequence.shufle=true", async ({ directory, write, cli }) => {
      await write("pkg/a.test.ts", recordExecution);
      const result = await cli("pkg/a.test.ts");
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout + result.stderr).toContain("shufle");
      await expect(executionReceipt(directory, "a.test.ts")).rejects.toMatchObject({
        code: "ENOENT",
      });
    }));

  it("reports an unstarted fork as an unhandled error even when Vitest reports the run passed", () =>
    withTestPackage("vp test run", async ({ directory, write, runGroup }) => {
      await write(
        "pkg/vite.config.ts",
        'export default {test:{pool:"forks",execArgv:["--require","./missing-worker-preload.cjs"],reporters:["./reporter.mjs"]}};',
      );
      await write(
        "pkg/reporter.mjs",
        `import {writeFileSync} from "node:fs";
        export default class {
          onTestRunEnd(modules, errors, reason) {
            writeFileSync("worker-report.json", JSON.stringify({
              reason, modules: modules.length, errors: errors.map(error => error.message),
            }));
          }
        }`,
      );
      await write("pkg/unstarted.test.ts", recordExecution);

      const result = runGroup("pkg", "./unstarted.test.ts", "--", "--passWithNoTests");
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const report = JSON.parse(
        await NodeFSP.readFile(NodePath.join(directory, "pkg/worker-report.json"), "utf8"),
      );
      expect(report).toEqual({
        reason: "passed",
        modules: 0,
        errors: [
          expect.stringMatching(
            /^\[vitest-pool\]: (?:Worker forks emitted error\.|Failed to start forks worker for test files )/,
          ),
        ],
      });
    }));

  it("uses Vitest's configured teardown timeout when a reporter keeps an interval open", () =>
    withTestPackage("vp test run", async ({ directory, write, cli }) => {
      await write(
        "pkg/vite.config.ts",
        'export default {test:{teardownTimeout:250,reporters:["./reporter.mjs"]}};',
      );
      await write(
        "pkg/reporter.mjs",
        `import {writeFileSync} from "node:fs";
        export default class {
          onTestRunEnd() {
            const interval = setInterval(() => {}, 1000);
            setTimeout(() => { clearInterval(interval); process.exitCode = 29; }, 5000).unref();
          }
          onProcessTimeout() { writeFileSync("teardown.ran", "ran"); }
        }`,
      );
      await write("pkg/keepalive.test.ts", recordExecution);

      const result = await cli("pkg/keepalive.test.ts");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await executionReceipt(directory, "teardown")).toBe("ran");
    }));

  it("uses filesystem identity for a Greek sigma selection and its cache exception", () =>
    withFixture(async ({ directory, write, cli }) => {
      const disk = "οσ-1.test.ts";
      const alias = "ΟΣ-1.test.ts";
      await write(disk, 'import {test} from "vite-plus/test"; test("selected", () => {});');
      const equivalent = await NodeFSP.access(NodePath.join(directory, alias)).then(
        () => true,
        () => false,
      );
      const report = NodePath.join(directory, "selected.json");
      const result = await cli("--report", report, "--uncached", alias, alias);
      if (!equivalent) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("No test files matched");
        return;
      }
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const recorded = JSON.parse(await NodeFSP.readFile(report, "utf8"));
      expect(recorded.files).toEqual([disk]);
      expect(
        recorded.summary.tasks.filter(
          (task: { task_name: string }) =>
            task.task_name.includes("test-cache:") && !task.task_name.endsWith("test-cache:run"),
        ),
      ).toMatchObject([{ result: { Spawned: { cache_status: "Disabled" } } }]);
    }));

  it("reuses individual results and invalidates filesystem inputs", () =>
    withFixture(async ({ write, run, hits }) => {
      expect(await run()).toBe(0);
      expect(await hits()).toBe(0);
      await write("fixture.txt", "hello changed");
      expect(await run()).toBe(0);
      expect(await hits()).toBe(1);
    }));

  it("reuses cached check:changed test groups when transient VP_* runner env vars change", () =>
    withFixture(async ({ runChanged, hits }) => {
      expect(
        await runChanged(["b.test.ts"], {
          VP_RUN: undefined,
          VP_PATH_INJECTED_TOOLS: "node,npm,npx",
          VP_CLI_BIN: "/first/bin/vp",
          VP_RAW_SUBCOMMAND: "run",
          VP_USER_AGENT: "vp/1.8.0",
          VP_PACKAGE_NAME: "@t3tools/monorepo",
          VP_RUN_IPC_NAME: undefined,
          VP_RUN_NODE_CLIENT_PATH: undefined,
          VP_HOME: "/first/vp",
        }),
      ).toBe(0);
      expect(await hits()).toBe(0);

      // Switching from direct node (VP_RUN unset) to vp run (VP_RUN="1") and changing other
      // excluded Vite+ runner metadata must still hit the cached test group.
      expect(
        await runChanged(["b.test.ts"], {
          VP_RUN: "1",
          VP_PATH_INJECTED_TOOLS: "node,pnpm,pnpx",
          VP_CLI_BIN: "/second/bin/vp",
          VP_RAW_SUBCOMMAND: "exec",
          VP_USER_AGENT: undefined,
          VP_PACKAGE_NAME: undefined,
          VP_RUN_IPC_NAME: "ipc-session-2",
          VP_RUN_NODE_CLIENT_PATH: "/second/client.js",
          VP_HOME: "/first/vp",
        }),
      ).toBe(0);
      expect(await hits()).toBe(1);

      // The maintenance resolver uses VP_HOME to locate shims.
      expect(
        await runChanged(["b.test.ts"], {
          VP_RUN: "1",
          VP_PATH_INJECTED_TOOLS: "node,pnpm,pnpx",
          VP_CLI_BIN: "/second/bin/vp",
          VP_RAW_SUBCOMMAND: "exec",
          VP_USER_AGENT: undefined,
          VP_PACKAGE_NAME: undefined,
          VP_RUN_IPC_NAME: "ipc-session-2",
          VP_RUN_NODE_CLIENT_PATH: "/second/client.js",
          VP_HOME: "/second/vp",
        }),
      ).toBe(0);
      expect(await hits()).toBe(0);
    }));

  it("reuses cached check:changed test groups across sign-in tokens and a slot wrapper's worker count", () =>
    withFixture(async ({ write, runChanged, hits }) => {
      const names = [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "GITHUB_TOKEN",
        "AGENT_HEAVY_RUN_TOKEN",
        "VITEST_MAX_WORKERS",
        "DOCKER_HOST",
        "BUILDKIT_HOST",
        "COMPOSE_PROJECT_NAME",
        "COREPACK_HOME",
        "VSCODE_IPC_HOOK_CLI",
        "JB_IDE_SESSION",
        "NEXT_SECRET",
        "VERCEL_ID",
        "GITHUB_RUN_ID",
        "RUNNER_NAME",
        "ACTIONS_ID_TOKEN_REQUEST_URL",
        "VITE_PRIVATE_KEY",
        "PLAYWRIGHT_PASSWORD",
        "T3_TEST_SECRET",
        "VP_SECRET",
        "VITEST_SECRET",
        "LC_SECRET",
      ];
      // A test that could read a value outside the key would be replayed for a value it never saw.
      await write(
        "env.test.ts",
        `import { expect, it } from "vite-plus/test";
it("receives none of them", () => {
  expect(${JSON.stringify(names)}.filter((name) => name in process.env)).toEqual([]);
  expect(process.env.NODE_OPTIONS ?? "").not.toContain("stack-trace-limit");
  expect(process.env.PATH).not.toContain("codex-arg0fixture");
  expect(process.env.GITHUB_ACTIONS).toBe("false");
  expect(process.env.VITE_RELEASE_CHANNEL).toBe("preview");
  expect(process.env.VERCEL_ENV).toBe("preview");
  expect(process.env.LC_ALL).toBe("C");
});
`,
      );
      const path = process.env.PATH;
      const env = (value: string) => {
        const chat = NodePath.join(
          NodeOS.tmpdir(),
          "tmp",
          "arg0-linux",
          "codex-arg0fixture" + value,
        );
        return {
          ...Object.fromEntries(names.map((name) => [name, value])),
          PATH: chat + NodePath.delimiter + path,
          NODE_OPTIONS: "--stack-trace-limit=" + value,
          GITHUB_ACTIONS: "false",
          VITE_RELEASE_CHANNEL: "preview",
          VERCEL_ENV: "preview",
          LC_ALL: "C",
        };
      };
      expect(await runChanged(["env.test.ts"], env("1"))).toBe(0);
      expect(await hits()).toBe(0);
      expect(await runChanged(["env.test.ts"], env("2"))).toBe(0);
      expect(await hits()).toBe(1);
    }));

  it("gives check:changed's test groups the Windows job's report files outside the cache key", () =>
    withFixture(async ({ directory, write, runChanged, hits }) => {
      await write(
        "slow.test.ts",
        `import {test,expect} from "vite-plus/test"; import {setTimeout} from "node:timers/promises";
        test("slow", async () => {
          expect(process.env.T3_CI_WINDOWS_RECEIPT).toBeTruthy();
          await setTimeout(1_100);
        }, 4_000);`,
      );
      const job = (name: string, started: number) => ({
        T3_CI_WINDOWS_JOB_START: String(started),
        T3_CI_WINDOWS_OUTLIERS: NodePath.join(directory, "node_modules", `${name}.jsonl`),
        T3_CI_WINDOWS_RECEIPT: NodePath.join(directory, "node_modules", `${name}.txt`),
      });
      const first = job("first", Date.UTC(2026, 11, 11, 17));

      expect(await runChanged(["slow.test.ts"], first)).toBe(0);
      expect(await hits()).toBe(0);
      expect(
        JSON.parse(await NodeFSP.readFile(first.T3_CI_WINDOWS_OUTLIERS, "utf8")),
      ).toMatchObject({ file: "slow.test.ts", name: "slow", failed: false, timeoutMs: 4_000 });
      const report = NodePath.join(directory, "node_modules");
      const attempts = await windowsAttempts(report);
      expect(attempts).toMatchObject([
        {
          version: 1,
          attempt: 1,
          selected: 1,
          discovered: 1,
          excluded: 0,
          observed: 1,
          outcome: "passed",
        },
      ]);

      const second = job("second", Date.UTC(2026, 11, 12, 17));
      expect(await runChanged(["slow.test.ts"], second)).toBe(0);
      expect(await hits()).toBe(1);
      expect(await windowsAttempts(report)).toEqual(attempts);
    }));

  it("never caches failures", () =>
    withFixture(async ({ write, run, hits }) => {
      expect(await run()).toBe(0);
      await write("fixture.txt", "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await hits()).toBe(1);
    }));

  it.skipIf(isWindowsHost)("escapes line breaks in edited test annotations", () =>
    withFixture(async ({ runGroup }) => {
      const result = runGroup(
        "",
        "--require-all",
        ":edited:./missing%\r\n.test.ts",
        "./b.test.ts",
        "--",
        "--passWithNoTests",
      );
      expect(result.stdout, result.stderr).toContain("::missing%25%0D%0A.test.ts not run here");
    }),
  );

  it("runs uncached files every time", () =>
    withFixture(async ({ directory, write, run }) => {
      await write(
        "b.test.ts",
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
    }));

  // Git runs `git-receive-pack` for a local remote through sh, which is an MSYS program on Windows.
  it("pushes to a local repository from a test group", () =>
    withFixture(async ({ write, run, readLastSummary, hits }) => {
      await write(
        "push.test.ts",
        `import {test,expect} from "vite-plus/test"; import {execFileSync} from "node:child_process"; import {mkdtempSync,rmSync} from "node:fs"; import {tmpdir} from "node:os"; import {join} from "node:path";
test("push", () => {
  const remote = mkdtempSync(join(tmpdir(), "cached-tests-remote-"));
  const repo = mkdtempSync(join(tmpdir(), "cached-tests-repo-"));
  try {
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {cwd, encoding: "utf8", stdio: "pipe"});
    git(remote, "init", "--bare", "--quiet");
    git(repo, "init", "--quiet", "--initial-branch=main");
    git(repo, "commit", "--allow-empty", "--quiet", "-m", "initial");
    git(repo, "push", "--quiet", remote, "main");
    expect(git(remote, "rev-parse", "main")).toBe(git(repo, "rev-parse", "main"));
  } finally {
    rmSync(remote, {recursive: true, force: true});
    rmSync(repo, {recursive: true, force: true});
  }
});`,
      );
      expect(await run(["push.test.ts"])).toBe(0);
      const summary: { tasks: Array<{ task_name: string; result: unknown }> } = JSON.parse(
        await readLastSummary(),
      );
      expect(summary.tasks.filter((task) => task.task_name.includes("test-cache:"))).toHaveLength(
        1,
      );
      // A replay shows the group ran cached, so the push ran under Vite+'s file tracker.
      expect(await run(["push.test.ts"])).toBe(0);
      expect(await hits()).toBe(1);
    }));
});

// Each row is one Git process's trace2 perf events, with `checkout` this checkout and `other` a
// folder outside it.
describe("readsCheckoutGit", () => {
  const quotePerf = (word: string) =>
    /^[A-Za-z0-9+,\-./:=@^_]+$/.test(word)
      ? word
      : `'${word.replaceAll("'", "'\\''").replaceAll("!", "'\\!'")}'`;
  const perf = (event: string, payload: string, full = false) =>
    `${full ? "21:03:24.371788 common-init.c:78             | " : ""}d0 | main                     | ${event.padEnd(12)} |     |           |           |              | ${payload}`;
  const start = (...argv: Array<string>) => perf("start", argv.map(quotePerf).join(" "));
  const repo = (worktree: string) => perf("def_repo", `worktree:${quotePerf(worktree)}`);
  const param = (name: string, value: string) => perf("def_param", `${name}:${value}`);

  it.each<
    [
      string,
      boolean,
      (checkout: string, other: string) => Array<string>,
      ((
        checkout: string,
        other: string,
      ) => {
        checkoutPaths?: Array<string>;
        cwd?: string;
        platform?: NodeJS.Platform;
        eol?: string;
      })?,
    ]
  >([
    ["upload-pack serving the checkout", true, (checkout) => [start("git-upload-pack", checkout)]],
    [
      "upload-pack in a linked worktree's git dir",
      true,
      (checkout) => [repo(NodePath.join(checkout, ".git", "worktrees", "linked"))],
    ],
    [
      "upload-pack with an unnormalized path through a deleted temp cwd",
      true,
      (checkout, other) => [
        start("git-upload-pack", `${other}/deleted/../../${NodePath.basename(checkout)}/.git`),
      ],
    ],
    [
      "full (non-brief) trace2 perf lines with CRLF",
      true,
      (checkout) => [perf("start", `git-upload-pack ${quotePerf(checkout)}`, true)],
      () => ({ eol: "\r\n" }),
    ],
    [
      "--git-dir naming the checkout's git dir",
      true,
      (checkout, other) => [
        start("git", `--git-dir=${NodePath.join(checkout, ".git")}`, "log"),
        repo(other),
      ],
    ],
    [
      "a relative GIT_DIR from another repository",
      true,
      (checkout, other) => [
        start("git", "log"),
        param("GIT_DIR", NodePath.relative(other, NodePath.join(checkout, ".git"))),
        repo(other),
      ],
    ],
    [
      "--bare --git-dir=.git in a linked worktree",
      true,
      () => [start("git", "--bare", "--git-dir=.git", "rev-parse", "HEAD")],
      (checkout, other) => ({
        checkoutPaths: [
          checkout,
          NodePath.join(other, "common.git", "worktrees", "linked"),
          NodePath.join(other, "common.git"),
        ],
        cwd: checkout,
      }),
    ],
    [
      "relative path from a package subdirectory inside the checkout",
      true,
      () => [start("git", "ls-remote", "../..")],
      (checkout) => ({ cwd: NodePath.join(checkout, "apps", "server") }),
    ],
    [
      "relative --git-dir from a package subdirectory inside the checkout",
      true,
      () => [start("git", "--bare", "--git-dir=../../.git", "rev-parse", "HEAD")],
      (checkout) => ({ cwd: NodePath.join(checkout, "apps", "server") }),
    ],
    [
      "relative path from an ancestor directory between cwd and checkout",
      true,
      () => [start("git", "ls-remote", "..")],
      (checkout) => ({ cwd: NodePath.join(checkout, "apps", "server") }),
    ],
    [
      "non-checkout relative args from a package subdirectory",
      false,
      () => [start("git", "hash-object", "src/a.ts")],
      (checkout) => ({ cwd: NodePath.join(checkout, "apps", "server") }),
    ],
    [
      "C-quoted GIT_ALTERNATE_OBJECT_DIRECTORIES with embedded delimiter pointing at the checkout",
      true,
      (checkout, other) => [
        start("git", "rev-parse", "--git-dir"),
        param(
          "GIT_ALTERNATE_OBJECT_DIRECTORIES",
          `"${other.replaceAll("\\", "\\\\")}/a${NodePath.delimiter}b"${NodePath.delimiter}"${NodePath.join(checkout, ".git", "objects").replaceAll("\\", "\\\\")}"`,
        ),
        repo(other),
      ],
    ],
    [
      "C-quoted GIT_ALTERNATE_OBJECT_DIRECTORIES pointing only outside the checkout",
      false,
      (_, other) => [
        start("git", "rev-parse", "--git-dir"),
        param(
          "GIT_ALTERNATE_OBJECT_DIRECTORIES",
          `"${other.replaceAll("\\", "\\\\")}/a${NodePath.delimiter}b"${NodePath.delimiter}"${other.replaceAll("\\", "\\\\")}/c\\040d"`,
        ),
        repo(other),
      ],
    ],
    [
      "malformed unclosed quote in GIT_ALTERNATE_OBJECT_DIRECTORIES",
      true,
      (_, other) => [
        start("git", "rev-parse", "--git-dir"),
        param("GIT_ALTERNATE_OBJECT_DIRECTORIES", `"${other}/unclosed`),
        repo(other),
      ],
    ],
    [
      "Windows file:///C:/... URL pointing at the checkout",
      true,
      () => [start("git", "clone", "file:///C:/Work/Repo")],
      () => ({
        checkoutPaths: ["C:\\Work\\Repo", "C:\\Work\\Repo\\.git"],
        cwd: "C:\\Other",
        platform: "win32",
      }),
    ],
    [
      "Windows unnormalized forward-slash path with case differences",
      true,
      () => [start("git-upload-pack", "c:/work/deleted/../repo/.git")],
      () => ({
        checkoutPaths: ["C:\\Work\\Repo", "C:\\Work\\Repo\\.git"],
        cwd: "C:\\Other",
        platform: "win32",
      }),
    ],
    [
      "macOS case-insensitive path matching",
      true,
      () => [start("git-upload-pack", "/USERS/DEV/WORK/REPO")],
      () => ({
        checkoutPaths: ["/Users/dev/Work/Repo", "/Users/dev/Work/Repo/.git"],
        cwd: "/Users/dev/Work/Repo",
        platform: "darwin",
      }),
    ],
    [
      "bare repository GIT_DIR:. without def_repo (such as git push to a temp bare remote)",
      false,
      () => [start("git", "unpack-objects"), param("GIT_DIR", ".")],
    ],
    [
      "relative GIT_DIR:.git without def_repo from a package subdirectory",
      true,
      () => [start("git", "rev-parse", "--git-dir"), param("GIT_DIR", "../../.git")],
      (checkout) => ({
        checkoutPaths: [checkout, NodePath.join(checkout, ".git")],
        cwd: NodePath.join(checkout, "apps", "server"),
      }),
    ],
    [
      "multiline alias and exec events in another repository",
      false,
      (_, other) => [
        perf("version", "2.56.1"),
        perf("alias", "alias:myalias argv:[\x27echo hi\necho bye\x27]"),
        perf("exec", "argv:[\x27echo a\nb\x27]"),
        repo(other),
      ],
    ],
    [
      "relative arguments, multiline commit message, and multiline error in another repository",
      false,
      (_, other) => [
        perf("version", "2.56.1"),
        start("git", "commit", "-m", "title\n\nbody with 'quote' and !bang"),
        repo(other),
        perf("error", "....first line\n\nsecond line"),
      ],
    ],
    [
      "quoted def_repo path with spaces, quotes, and bang inside the checkout",
      true,
      (checkout) => [repo(NodePath.join(checkout, "sub 'with' !bang"))],
    ],
    ["a carriage return in another worktree", false, (_, other) => [repo(other + "\r")]],
    ["an empty start argv", true, () => [perf("start", "")]],
    ["a start line with an unclosed quote", true, () => [perf("start", "git 'unclosed")]],
    ["a repository without worktree prefix", true, () => [perf("def_repo", "")]],
    [
      "a truncated line after version",
      true,
      () => [perf("version", "2.56.1"), "d0 | main | def_re"],
    ],
  ])("tells whether %s reads the checkout: %s", (_, expected, events, configure) => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "trace-")));
    try {
      const checkout = NodePath.join(root, "checkout");
      const other = NodePath.join(root, "other");
      const traces = NodePath.join(root, "traces");
      NodeFS.mkdirSync(traces);
      const options = configure?.(checkout, other);
      NodeFS.writeFileSync(
        NodePath.join(traces, "process"),
        events(checkout, other).join(options?.eol ?? "\n"),
      );
      expect(
        readsCheckoutGit(
          traces,
          options?.checkoutPaths ?? [checkout, NodePath.join(checkout, ".git")],
          {
            cwd: options?.cwd,
            platform: options?.platform,
          },
        ),
      ).toBe(expected);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts an unparseable, empty, or discarded trace file as a read", () => {
    const traces = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "trace-"));
    try {
      NodeFS.writeFileSync(NodePath.join(traces, "process"), '{"event":"start","argv":[');
      expect(readsCheckoutGit(traces, [NodePath.join(traces, "checkout")])).toBe(true);
      NodeFS.writeFileSync(NodePath.join(traces, "process"), "");
      expect(readsCheckoutGit(traces, [NodePath.join(traces, "checkout")])).toBe(true);
      NodeFS.rmSync(NodePath.join(traces, "process"));
      NodeFS.writeFileSync(
        NodePath.join(traces, "git-trace2-discard"),
        [perf("version", "2.56.1"), repo(NodePath.join(traces, "other"))].join("\n"),
      );
      expect(readsCheckoutGit(traces, [NodePath.join(traces, "checkout")])).toBe(true);
    } finally {
      NodeFS.rmSync(traces, { recursive: true, force: true });
    }
  });

  it("detects a real git child via GIT_TRACE2_PERF even when GIT_TRACE2_EVENT is overwritten", () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "trace-")));
    try {
      const checkout = NodePath.join(root, "checkout");
      const traces = NodePath.join(root, "traces");
      const eventFile = NodePath.join(root, "event.jsonl");
      NodeFS.mkdirSync(checkout);
      NodeFS.mkdirSync(traces);
      const baseEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
      );
      NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: checkout, env: baseEnv });
      NodeChildProcess.execFileSync("git", ["rev-parse", "--git-dir"], {
        cwd: checkout,
        env: {
          ...baseEnv,
          GIT_TRACE2_PERF: traces,
          GIT_TRACE2_PERF_BRIEF: "1",
          GIT_TRACE2_EVENT: eventFile,
        },
      });
      expect(readsCheckoutGit(traces, [checkout, NodePath.join(checkout, ".git")])).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not flag a real git push to a temp bare remote as reading the checkout", () => {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "trace-")));
    try {
      const checkout = NodePath.join(root, "checkout");
      const remote = NodePath.join(root, "origin.git");
      const work = NodePath.join(root, "work");
      const traces = NodePath.join(root, "traces");
      NodeFS.mkdirSync(checkout);
      NodeFS.mkdirSync(work);
      NodeFS.mkdirSync(traces);
      const baseEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
      );
      const runGit = (args: ReadonlyArray<string>, cwd: string, extraEnv?: NodeJS.ProcessEnv) =>
        NodeChildProcess.execFileSync("git", [...args], {
          cwd,
          env: {
            ...baseEnv,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
            ...extraEnv,
          },
        });
      runGit(["init", "-q"], checkout);
      runGit(["init", "-q", "--bare", remote], root);
      runGit(["init", "-q", "-b", "main"], work);
      NodeFS.writeFileSync(NodePath.join(work, "a.txt"), "hello\n");
      runGit(["add", "a.txt"], work);
      runGit(["commit", "-q", "-m", "init"], work);
      runGit(["push", "-q", remote, "HEAD:refs/heads/main"], work, {
        GIT_TRACE2_PERF: traces,
        GIT_TRACE2_PERF_BRIEF: "1",
        GIT_TRACE2_ENV_VARS:
          "GIT_DIR,GIT_COMMON_DIR,GIT_WORK_TREE,GIT_OBJECT_DIRECTORY,GIT_ALTERNATE_OBJECT_DIRECTORIES,GIT_INDEX_FILE",
        GIT_TRACE2_MAX_FILES: "0",
      });
      expect(
        readsCheckoutGit(traces, [checkout, NodePath.join(checkout, ".git")], { cwd: checkout }),
      ).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("repositoryCheckTasks", () => {
  it.each([
    ["no .git, so knip reads the .gitignore files above it", {}, true],
    ["an exclude file of comments", { ".git/info/exclude": "# git init\n" }, false],
    ["an exclude pattern", { ".git/info/exclude": "# git init\nsrc/local.ts\n" }, true],
    ["a worktree's .git file", { ".git": "gitdir: ../main/.git/worktrees/x\n" }, false],
    [
      "an exclude pattern a worktree's .git file leads to",
      { ".git": "gitdir: gitdir\n", "gitdir/info/exclude": "src/local.ts\n" },
      true,
    ],
    ["a .git file that names no gitdir", { ".git": "not a gitdir\n" }, true],
    ["a gitdir it cannot read", { ".git": "gitdir: a\0b\n" }, true],
  ] as const)("knip reads untracked ignores with %s", (_name, files, expected) => {
    const directory = NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "knip-ignores-"));
    try {
      for (const [file, content] of Object.entries(files)) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(directory, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(directory, file), content);
      }
      expect(knipReadsUntrackedIgnores(directory)).toBe(expected);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("replays knip after a rebase over release notes and reruns it for every input that matters", () => {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const directory = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "repository-checks-")),
    );
    try {
      const write = (file: string, content: string) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(directory, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(directory, file), content);
      };
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
      );
      Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
      const git = (...args: Array<string>) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
          { cwd: directory, env, stdio: "pipe" },
        );
      const knip = () =>
        NodeChildProcess.spawnSync(
          process.execPath,
          [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), "run", "knip:check:files"],
          {
            cwd: directory,
            encoding: "utf8",
            env: {
              ...env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            timeout: 60_000,
          },
        );
      write(".gitignore", "node_modules/\ncache/\n");
      write("package.json", JSON.stringify({ name: "fixture", type: "module" }));
      write("knip.json", JSON.stringify({ entry: ["src/index.ts"], project: ["src/**/*.ts"] }));
      write(
        "vite.config.mjs",
        `import { repositoryCheckTasks } from ${JSON.stringify(
          NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "cached-tests.ts")).href,
        )};
          const { "knip:check:files": files } = repositoryCheckTasks(${JSON.stringify(directory)});
          export default { run: { tasks: { "knip:check:files": files } } };`,
      );
      write("src/index.ts", "export default 1;\n");
      write("docs/release-notes.md", "## First\n");
      write("docs/release-notes.d/2026-11-01-first.md", "## First fragment\n");
      write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\n");
      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "fixture");

      const first = knip();
      expect(first.status, first.stdout + first.stderr).toBe(0);

      write("docs/release-notes.md", "## Second\n\n## First\n");
      write("docs/release-notes.d/2026-11-02-second.md", "## Second fragment\n");
      git("add", "docs");
      git("commit", "-q", "-m", "an unrelated commit on main");
      const rebased = knip();
      expect(rebased.status, rebased.stdout + rebased.stderr).toBe(0);
      expect(rebased.stdout + rebased.stderr).toContain("cache hit");

      write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\n\nsettings: {}\n");
      const relinked = knip();
      expect(relinked.status, relinked.stdout + relinked.stderr).toBe(0);
      expect(relinked.stdout + relinked.stderr).toContain("cache miss");

      write("src/unused.ts", "export const unused = 1;\n");
      const added = knip();
      expect(added.status, added.stdout + added.stderr).toBe(1);
      expect(added.stdout).toContain("src/unused.ts");

      write(".git/info/exclude", "src/unused.ts\n");
      const excluded = knip();
      expect(excluded.status, excluded.stdout + excluded.stderr).toBe(0);
      write(".git/info/exclude", "# no patterns\n");
      const included = knip();
      expect(included.status, included.stdout + included.stderr).toBe(1);
      expect(included.stdout).toContain("src/unused.ts");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
