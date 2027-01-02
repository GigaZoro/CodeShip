// @effect-diagnostics nodeBuiltinImport:off - real repositories show which one a fixture's git wrote to.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { git, writeScratch } from "./mobile-behavior/environment.ts";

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
