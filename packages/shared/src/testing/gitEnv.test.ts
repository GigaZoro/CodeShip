// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-limits.cjs";
import { GIT_REPOSITORY_ENV } from "./gitEnv.ts";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

describe("git test setup", () => {
  it("starts tests without the repository selectors git exported to the run", async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("GIT_DIR", "/repo/.git/worktrees/wt");
    vi.stubEnv("GIT_INDEX_FILE", "/repo/.git/worktrees/wt/index");
    vi.stubEnv("GIT_EDITOR", "true");

    vi.resetModules();
    await import("./gitEnv.ts");

    expect(process.env).not.toHaveProperty("GIT_DIR");
    expect(process.env).not.toHaveProperty("GIT_INDEX_FILE");
    expect(process.env.GIT_EDITOR).toBe("true");
  });

  it("unsets a selector under the spelling Windows passed it in", () => {
    const inherited = { Git_Dir: "C:\\repo\\.git", GIT_EDITOR: "true", PATH: "C:\\bin" };
    expect(Object.keys(unsetInheritedGitRepositoryEnv(inherited, "win32"))).toEqual(["Git_Dir"]);
    expect(Object.keys(unsetInheritedGitRepositoryEnv(inherited, "linux"))).toEqual([]);
  });
});

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");

// Git for Windows opens /dev/null, not os.devNull (\\.\nul).
const isolated = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = isolated) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    windowsHide: true,
  }).trim();

// Reads the file itself, so a checkout that turned bare still answers.
const configValue = (repo: string, key: string) => {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["config", "--file", NodePath.join(repo, ".git", "config"), "--get", key],
    { env: isolated, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BYTES, windowsHide: true },
  );
  return result.status === 0 ? result.stdout.trim() : undefined;
};

const fixtureSetup = `
const { execFileSync } = require("node:child_process");
execFileSync("git", ["init", "--quiet"], { stdio: "ignore" });
execFileSync("git", ["config", "user.name", "Fixture"], { stdio: "ignore" });`;

it("keeps a fixture's git init and git config in its own folder when a worktree's hook started the run", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-env-test-")),
  );
  try {
    const main = NodePath.join(root, "main");
    const worktree = NodePath.join(root, "worktree");
    const fixture = NodePath.join(root, "fixture");
    NodeFS.mkdirSync(main);
    NodeFS.mkdirSync(fixture);
    git(main, ["init", "--quiet"]);
    git(main, [
      "-c",
      "user.name=Owner",
      "-c",
      "user.email=owner@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    git(main, ["worktree", "add", "--quiet", worktree]);
    const worktreeGitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);

    // A test process that loads the setup file, started with what git exports to a hook it runs in a
    // linked worktree.
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "--import",
        NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "gitEnv.ts")).href,
        "-e",
        fixtureSetup,
      ],
      {
        cwd: fixture,
        env: {
          ...isolated,
          GIT_DIR: worktreeGitDir,
          GIT_INDEX_FILE: NodePath.join(worktreeGitDir, "index"),
        },
        stdio: "pipe",
        windowsHide: true,
      },
    );

    expect(configValue(main, "core.bare")).toBe("false");
    expect(configValue(main, "user.name")).toBeUndefined();
    expect(configValue(fixture, "user.name")).toBe("Fixture");
    expect(git(main, ["status", "--porcelain"])).toBe("");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("overrides the machine's autocrlf and long-path settings for every package's fixtures", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-env-config-"));
  try {
    const globalConfig = NodePath.join(root, "gitconfig");
    // What windows-2025 runners set globally.
    NodeFS.writeFileSync(globalConfig, "[core]\n\tautocrlf = true\n\tlongpaths = false\n");
    const read = (key: string) =>
      NodeChildProcess.execFileSync(
        process.execPath,
        [
          "--import",
          NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "gitEnv.ts")).href,
          "-e",
          `process.stdout.write(require("node:child_process").execFileSync("git", ["config", "--get", ${JSON.stringify(key)}], { encoding: "utf8" }))`,
        ],
        {
          cwd: root,
          env: {
            ...Object.fromEntries(
              Object.entries(isolated).filter(
                ([key]) => !/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/i.test(key),
              ),
            ),
            GIT_CONFIG_GLOBAL: globalConfig.replaceAll("\\", "/"),
          },
          encoding: "utf8",
          windowsHide: true,
        },
      ).trim();
    expect([read("core.autocrlf"), read("core.longpaths")]).toEqual(["false", "true"]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("clears every variable this git scopes to one repository", () => {
  const local = git(NodeOS.tmpdir(), ["rev-parse", "--local-env-vars"]).split(/\r?\n/);
  expect(local).toContain("GIT_DIR");
  expect(GIT_REPOSITORY_ENV).toEqual(expect.arrayContaining(local));
});

// node:test files load no setup file, so each one that runs git clears git's variables itself or
// through a local helper it imports.
const clearsGitEnv = (file: string, seen = new Set<string>()): boolean => {
  if (seen.has(file)) return false;
  seen.add(file);
  const source = NodeFS.readFileSync(file, "utf8");
  if (/\/\^GIT_\/i\.test\((\w+)\)\) delete process\.env\[\1\]/.test(source)) return true;
  for (const [, specifier] of source.matchAll(/(?:\brequire\(\s*|\bfrom\s+)["'](\.[^"']+)["']/g)) {
    if (!specifier) continue;
    const resolved = NodePath.resolve(NodePath.dirname(file), specifier);
    if (NodeFS.existsSync(resolved) && NodeFS.statSync(resolved).isFile()) {
      if (clearsGitEnv(resolved, seen)) return true;
    }
  }
  return false;
};

// @test-input ../../../../.github/scripts/*.test.{cjs,mjs,js}
it("clears git's variables in every node:test file that runs git", () => {
  const files = NodeFS.globSync(".github/scripts/*.test.{cjs,mjs,js}", { cwd: repoRoot });
  const unguarded = files.filter((file) => {
    const fullPath = NodePath.join(repoRoot, file);
    const source = NodeFS.readFileSync(fullPath, "utf8");
    const runsGit = /["']git["']/.test(source);
    return runsGit && !clearsGitEnv(fullPath);
  });
  expect(files.length).toBeGreaterThan(3);
  expect(unguarded).toEqual([]);
});
