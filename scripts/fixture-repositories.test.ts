// @effect-diagnostics nodeBuiltinImport:off - real repositories show which one a fixture's git wrote to.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { fixtureEnv, git, writeScratch } from "./mobile-behavior/environment.ts";

it("the mobile behavior fixture leaves the repository alone whose hook or rebase started it", () => {
  const root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fixture-repositories-")),
  );
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const caller = NodePath.join(root, "caller");
  NodeFS.mkdirSync(caller);
  NodeFS.writeFileSync(NodePath.join(caller, "work.txt"), "the caller's work\n");
  git(caller, "init", "-q", "-b", "main");
  git(caller, "add", "-A");
  git(caller, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "work");
  NodeFS.writeFileSync(NodePath.join(caller, "work.txt"), "not committed yet\n");
  const state = () => ({
    log: git(caller, "log", "--format=%H"),
    status: git(caller, "status", "--porcelain"),
    config: NodeFS.readFileSync(NodePath.join(caller, ".git/config"), "utf8"),
  });
  const before = state();
  // What a hook of `caller` starts its programs with.
  const inherited = {
    GIT_DIR: NodePath.join(caller, ".git"),
    GIT_WORK_TREE: caller,
    GIT_INDEX_FILE: NodePath.join(caller, ".git/index"),
  };
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  // Windows takes a setting's name in any letters, so a filter that knows only git's own misses it.
  for (const [name, value] of Object.entries(inherited))
    vi.stubEnv(isWindowsHost ? name.toLowerCase() : name, value);

  writeScratch(NodePath.join(root, "fixture"), isWindowsHost);

  expect(state()).toEqual(before);
});

it.each([
  {
    settings: "the settings in the developer's home",
    env: (config: string) => ({ HOME: NodePath.dirname(config) }),
  },
  {
    settings: "the settings file the developer names",
    env: (config: string) => ({ GIT_CONFIG_GLOBAL: config }),
  },
  {
    settings: "the settings of the git command that started it",
    env: (config: string) => ({ GIT_CONFIG_PARAMETERS: `'include.path'='${config}'` }),
  },
  {
    settings: "the files the developer never commits",
    env: (config: string) => ({ XDG_CONFIG_HOME: NodePath.join(config, "../xdg") }),
  },
])("the mobile behavior fixture runs git without $settings", ({ env }) => {
  const root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fixture-settings-")),
  );
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const slashed = (...names: ReadonlyArray<string>) =>
    NodePath.join(root, ...names).replaceAll("\\", "/");
  NodeFS.mkdirSync(NodePath.join(root, "hooks"));
  for (const hook of ["pre-commit", "post-checkout"])
    NodeFS.writeFileSync(NodePath.join(root, "hooks", hook), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
  NodeFS.mkdirSync(NodePath.join(root, "xdg/git"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "xdg/git/ignore"), "README.md\n");
  // A key that only the developer's own checkouts name, and a hook folder for all of them.
  const config = slashed(".gitconfig");
  NodeFS.writeFileSync(
    config,
    `[commit]\n\tgpgSign = true\n[gpg]\n\tformat = ssh\n[core]\n\thooksPath = ${slashed("hooks")}\n`,
  );
  // The setup of this repository's tests turns signing off for every git they start.
  vi.stubEnv("GIT_CONFIG_COUNT", undefined);
  for (const [name, value] of Object.entries(env(config))) vi.stubEnv(name, value);

  const { workspace } = writeScratch(NodePath.join(root, "fixture"), isWindowsHost);

  // As the server and its commands do in the repository.
  NodeChildProcess.execFileSync(
    "git",
    ["-C", workspace, "worktree", "add", "-q", NodePath.join(root, "checkout")],
    { env: fixtureEnv(NodePath.join(root, "home")) },
  );

  expect(git(workspace, "log", "--format=%an %s")).toBe("eval init");
  expect(git(workspace, "ls-files")).toContain("README.md");
});
