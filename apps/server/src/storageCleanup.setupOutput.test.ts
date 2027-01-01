// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ownProcessGroup } from "@t3tools/shared/processGroup";
import { processPipe } from "@t3tools/shared/testing/leftoverChild";
import { queueWorktreeRelease } from "./workspace/worktreeRelease.ts";
import { decodeReleaseRequest } from "./workspace/WorktreeOwnershipStore.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { windowsRemovalStage } from "./vcs/worktreeRemoval.ts";
import { EXT_FILESYSTEM } from "../../../scripts/lib/pnpm-store-links.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  at,
  cleanupFixture,
  removeLockedWindowsFile,
  runCleanupTest,
  shell,
  withLockedWindowsFile,
} from "./storageCleanup.testkit.ts";

describe("owned setup output", () => {
  const scenarios = [
    "standard setup only",
    "idle dependencies removed after queueing",
    "idle dependencies removed after saving a build cache",
    "a locked installed file during release",
    "an added dependency file",
    "an edited dependency file",
    "a replaced done marker",
    "a changed proof",
    "a legacy done marker",
    "a real dotenv file",
    "a missing dotenv source",
    "a retargeted dependency symlink",
    "a dependency added during setup",
    "a dirty install input",
    "a dead setup owner",
    "a reused setup owner pid",
    "an unpublished success marker",
    "a prior proof without dependencies",
    "an unknown proof directory with saved ignored files",
    "an external junction",
    "a private file stream",
    "a private directory stream",
    "unverifiable staged setup output",
    "a failed private install",
    "an in-place failure after stage inspection",
    "a completed setup with a leftover stage",
    "a custom dependency ACL",
    "an existing stage junction",
    "a tracked stream on repeat",
    "a crashed setup publication",
    "a staged pnpmfile outside the checkout",
    "a dirty lock on repeat",
    "a dirty manifest on repeat",
    "an ignored override on repeat",
    "a committed lock change",
    "two in-place reruns",
    "an interrupted install followed by two reruns",
    "an unrelated source edit on repeat",
    "a build cache added after setup",
    "a hangup during install",
    "a setup with no time left for its proof",
    "a pnpm store that setup cannot find",
  ] as const;
  const checkSetups = <E>(
    title: string,
    run: (
      scenario: (typeof scenarios)[number],
      windowsRemoval?: boolean,
    ) => Effect.Effect<void, E, Scope.Scope>,
  ) => {
    const windowsOnly = [
      "an external junction",
      "a private file stream",
      "a private directory stream",
      "unverifiable staged setup output",
      "a failed private install",
      "an in-place failure after stage inspection",
      "a completed setup with a leftover stage",
      "a custom dependency ACL",
      "an existing stage junction",
      "a tracked stream on repeat",
      "a crashed setup publication",
      "a staged pnpmfile outside the checkout",
      "a dirty lock on repeat",
      "a dirty manifest on repeat",
      "an ignored override on repeat",
      "a committed lock change",
      "two in-place reruns",
      "an interrupted install followed by two reruns",
      "an unrelated source edit on repeat",
      "a setup with no time left for its proof",
    ];
    const windowsWithPosix = [
      "standard setup only",
      "idle dependencies removed after queueing",
      "idle dependencies removed after saving a build cache",
      "a locked installed file during release",
      "an edited dependency file",
      "a dirty install input",
      "a build cache added after setup",
      "a reused setup owner pid",
    ];
    describe.skipIf(isWindowsHost)("POSIX", () => {
      it.live.each(scenarios.filter((name) => !windowsOnly.includes(name)))(title, (name) =>
        run(name),
      );
      it.live("also exercises Windows removal after idle cleanup of a saved build cache", () =>
        run("idle dependencies removed after saving a build cache", true),
      );
    });
    describe.runIf(isWindowsHost)("Windows", () => {
      it.live.each(
        scenarios.filter((name) => windowsOnly.includes(name) || windowsWithPosix.includes(name)),
      )(title, (name) => run(name));
    });
  };

  checkSetups(
    "releases an ordinary completed worktree only with unchanged setup output (%s)",
    (scenario, windowsRemoval) =>
      runCleanupTest(
        Effect.gen(function* () {
          const localFs = yield* FileSystem.FileSystem;
          let stage = "";
          let markerRemoved = false;
          let injectLocked = scenario === "a locked installed file during release";
          const fixture = yield* cleanupFixture(undefined, true).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...localFs,
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    injectLocked &&
                    target === NodePath.join(stage, "node_modules/shared-dependency.js")
                  ) {
                    markerRemoved = !(yield* localFs.exists(
                      NodePath.join(stage, ".t3/setup-done"),
                    ));
                    if (isWindowsHost)
                      return yield* removeLockedWindowsFile(localFs, target, options);
                    return yield* localFs.remove(NodePath.join(target, "locked"));
                  }
                  yield* localFs.remove(target, options);
                }),
            }),
          );
          fixture.disable();
          const { fs, repo, command } = fixture;
          const worktree = yield* fs.realPath(fixture.worktree);
          stage = windowsRemovalStage(worktree);
          yield* fs.writeFileString(
            NodePath.join(repo, ".gitignore"),
            ".env\n.npmrc\nnode_modules/\n.t3/\n",
          );
          yield* fs.makeDirectory(NodePath.join(repo, "scripts/lib"), { recursive: true });
          yield* fs.makeDirectory(NodePath.join(repo, "packages/shared/src"), { recursive: true });
          yield* fs.makeDirectory(NodePath.join(repo, "apps/server"), { recursive: true });
          yield* fs.writeFileString(NodePath.join(repo, "apps/server/package.json"), "{}");
          yield* fs.writeFileString(
            NodePath.join(repo, "apps/server/local-source.txt"),
            "linked package source",
          );
          yield* fs.writeFileString(
            NodePath.join(repo, "pnpm-workspace.yaml"),
            "packages:\n  - apps/*\n",
          );
          yield* fs.writeFileString(NodePath.join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
          for (const file of [
            "t3.json",
            "scripts/setup-worktree.ts",
            "scripts/lib/install-worktree-dependencies.ts",
            "scripts/lib/check-error.ts",
            "scripts/lib/pnpm-store-links.ts",
            "scripts/lib/worktree-setup-progress.ts",
            "scripts/lib/worktree-setup-proof.ts",
            "scripts/lib/worktree-identity.ts",
            "scripts/lib/posix-worktree-metadata.ts",
            "scripts/lib/windows-worktree-files.ts",
            "packages/shared/src/processProbe.ts",
            "packages/shared/src/processStartTime.ts",
            "packages/shared/src/windowsSystem.ts",
          ]) {
            yield* fs.copyFile(
              NodePath.resolve(import.meta.dirname, "../../../", file),
              NodePath.join(repo, file),
            );
          }
          yield* command(repo, ["add", "."]);
          yield* command(repo, ["commit", "-m", "Configure standard setup"]);
          yield* command(worktree, ["merge", "--ff-only", "main"]);
          const mainEnv = NodePath.join(repo, ".env");
          const worktreeEnv = NodePath.join(worktree, ".env");
          const sentinel = NodePath.join(repo, "sentinel.txt");
          const existingStage = scenario === "an existing stage junction";
          if (existingStage) {
            yield* fs.writeFileString(sentinel, "keep");
            yield* fs.makeDirectory(NodePath.join(worktree, ".t3"));
            yield* Effect.promise(() =>
              NodeFSP.symlink(repo, NodePath.join(worktree, ".t3/setup-stage"), "junction"),
            );
          }
          if (!isWindowsHost) yield* fs.writeFileString(mainEnv, "example-main-value");
          if (scenario === "a real dotenv file")
            yield* fs.writeFileString(worktreeEnv, "local-value");
          if (scenario === "a dirty install input" || scenario === "two in-place reruns")
            yield* fs.writeFileString(
              NodePath.join(worktree, ".pnpmfile.cjs"),
              "use live checkout",
            );
          const fixturePackageManager = yield* fs.makeTempDirectoryScoped({ prefix: "setup-vp-" });
          yield* fs.writeFileString(
            NodePath.join(fixturePackageManager, "install.mjs"),
            String.raw`import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
if (process.env.T3_TEST_REJECT_INSTALL) throw new Error("unexpected repeat install");
if (process.env.T3_TEST_HANG_INSTALL) {
  // Ends with its pipe, so it outlives neither the test nor a setup that exited before it connected.
  const pipe = net.connect(process.env.T3_TEST_HANG_INSTALL, () => pipe.write(String(process.pid)));
  pipe.on("error", () => {});
  pipe.on("close", () => process.exit(1));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
const inWindowsStage = process.platform === "win32" && process.cwd().includes(path.sep + "setup-stage" + path.sep);
fs.appendFileSync(process.env.T3_TEST_INSTALL_LOG, (inWindowsStage ? "stage" : "install") + "\n");
if (!inWindowsStage && process.env.T3_TEST_FAIL_FALLBACK) throw new Error("failed fallback");
if (inWindowsStage && process.env.T3_TEST_SETUP_PID) {
  fs.writeFileSync("owner-sentinel.txt", "keep");
  process.kill(Number(process.env.T3_TEST_SETUP_PID), "SIGKILL");
  process.exit(1);
}
const withWindowsAliases = (value) =>
  inWindowsStage ? value[0].toLowerCase() + value.slice(1).split(path.sep).join("/") : value;
fs.mkdirSync("node_modules/.pnpm/example/node_modules/example", { recursive: true });
fs.mkdirSync("apps/server/node_modules", { recursive: true });
fs.writeFileSync("apps/server/node_modules/helper.js", "module");
if (!fs.existsSync("apps/server/node_modules/hardlinked.txt")) {
  fs.linkSync("apps/server/local-source.txt", "apps/server/node_modules/hardlinked.txt");
}
if (process.env.T3_TEST_CONCURRENT_WORKTREE) {
  const added = path.join(process.env.T3_TEST_CONCURRENT_WORKTREE, "apps/server/node_modules");
  fs.mkdirSync(added, { recursive: true });
  fs.writeFileSync(path.join(added, "local.js"), "added during setup");
}

fs.writeFileSync("node_modules/.pnpm/example/node_modules/example/index.js", "module");
fs.writeFileSync("node_modules/shared-dependency.js", "other installed module");
fs.mkdirSync("node_modules/.pnpm/copied@1.0.0/node_modules/copied", { recursive: true });
fs.writeFileSync("node_modules/.pnpm/copied@1.0.0/node_modules/copied/package.json", "{}");

if (!fs.existsSync("node_modules/example")) {
  const target = ".pnpm/example/node_modules/example";
  fs.symlinkSync(process.platform === "win32" ? withWindowsAliases(path.resolve("node_modules", target)) : target,
    "node_modules/example", process.platform === "win32" ? "junction" : "dir");
}
if (process.env.T3_TEST_STORE && !fs.existsSync("node_modules/shared.js")) {
  fs.linkSync(path.join(process.env.T3_TEST_STORE, "shared.js"), "node_modules/shared.js");
}
if (process.env.T3_TEST_STAGE_STREAM && inWindowsStage) {
  fs.writeFileSync("node_modules/.pnpm/example/node_modules/example/index.js:private", "keep");
  fs.symlinkSync(process.env.T3_TEST_VP, "node_modules/outside", "junction");
  if (process.env.T3_TEST_FAIL_STAGE) throw new Error("failed private install");
}
// pnpm writes the paths of its records and command shims in full on Windows only.
const cwd = process.cwd();
const windows = process.platform === "win32";
// Without work, or with another modulesDir, pnpm leaves the record of an earlier install as it is.
if (!process.env.T3_TEST_KEEP_RECORD) fs.writeFileSync("node_modules/.modules.yaml", JSON.stringify({
  // A storeDir setting can read a variable that only the install gets.
  storeDir: process.env.T3CODE_WORKTREE_PATH && process.env.T3_TEST_STORE_DIR,
  virtualStoreDir: windows ? path.join(cwd, "node_modules/.pnpm") : ".pnpm",
}));
if (windows) {
  const slashed = cwd.split(path.sep).join("/");
  const mounted = "/mnt/" + slashed[0].toLowerCase() + slashed.slice(2);
  for (const folder of ["node_modules/.bin", "apps/server/node_modules/.bin"]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "example.ps1"), [cwd, slashed, mounted].join("\n"));
  }
}
fs.writeFileSync("node_modules/.pnpm-workspace-state-v1.json", JSON.stringify({
  projects: { [withWindowsAliases(cwd)]: {}, [withWindowsAliases(path.join(cwd, "apps/server"))]: {} },
  pnpmfiles: [
    inWindowsStage && process.env.T3_TEST_OUTSIDE_PNPMFILE ||
    withWindowsAliases(path.join(cwd, ".pnpmfile.cjs"))
  ],
}));
if (fs.existsSync(".pnpmfile.cjs")) {
  fs.copyFileSync(".pnpmfile.cjs", "node_modules/seen-input.cjs");
}
fs.writeFileSync("node_modules/seen-inputs.json", JSON.stringify(Object.fromEntries(
  ["pnpm-lock.yaml", "pnpm-workspace.yaml", "apps/server/package.json", ".npmrc"]
    .filter((name) => fs.existsSync(name))
    .map((name) => [name, fs.readFileSync(name, "utf8")])
)));
`,
          );
          for (const [name, body] of [
            ["vp", '#!/bin/sh\nexec "$T3_TEST_NODE" "$T3_TEST_VP/install.mjs"\n'],
            ["vp.cmd", '@"%T3_TEST_NODE%" "%T3_TEST_VP%\\install.mjs"\r\n'],
          ] as const) {
            yield* fs.writeFileString(NodePath.join(fixturePackageManager, name), body, {
              mode: 0o755,
            });
          }
          yield* fs.writeFileString(NodePath.join(fixturePackageManager, "shared.js"), "shared");
          const race = scenario === "a dependency added during setup";
          const failFallback = scenario === "an in-place failure after stage inspection";
          const failStage = scenario === "a failed private install";
          const stageStream =
            scenario === "unverifiable staged setup output" || failFallback || failStage;
          const outsidePnpmfile = scenario === "a staged pnpmfile outside the checkout";
          const outsideConfig = NodePath.join(fixturePackageManager, "outside.cjs");
          const installLog = NodePath.join(fixturePackageManager, "install.log");
          const missingStore = scenario === "a pnpm store that setup cannot find";
          if (outsidePnpmfile) yield* fs.writeFileString(outsideConfig, "preserve");
          const hostEnvEntries = Object.entries(process.env);
          const hostPath =
            hostEnvEntries.find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
          const env = {
            ...Object.fromEntries(hostEnvEntries.filter(([name]) => name.toUpperCase() !== "PATH")),
            T3_TEST_CONCURRENT_WORKTREE: race ? worktree : "",
            T3_TEST_NODE: process.execPath,
            T3_TEST_INSTALL_LOG: installLog,
            T3_TEST_OUTSIDE_PNPMFILE: outsidePnpmfile ? outsideConfig : "",
            T3_TEST_STAGE_STREAM: stageStream ? "1" : "",
            T3_TEST_FAIL_STAGE: failStage ? "1" : "",
            T3_TEST_FAIL_FALLBACK: failFallback ? "1" : "",
            T3_TEST_HANG_INSTALL: "",
            T3_TEST_KEEP_RECORD: "",
            T3_TEST_VP: fixturePackageManager,
            T3_TEST_STORE: isWindowsHost ? fixturePackageManager : "",
            T3_TEST_STORE_DIR: missingStore
              ? NodePath.join(fixturePackageManager, "removed-store")
              : fixturePackageManager,
            T3CODE_PROJECT_ROOT: repo,
            PATH: fixturePackageManager + NodePath.delimiter + hostPath,
          };
          const setupCommand =
            (
              JSON.parse(yield* fs.readFileString(NodePath.join(worktree, "t3.json"))) as {
                scripts: Array<{ command: string; runOnWorktreeCreate?: boolean }>;
              }
            ).scripts.find((script) => script.runOnWorktreeCreate)?.command ?? "";
          expect(setupCommand).toBe("node scripts/setup-worktree.ts");
          const attempts = {
            interrupt: "process.env.T3_TEST_SETUP_PID = String(process.pid);",
            late: "const now = performance.now.bind(performance); performance.now = () => now() + 25 * 60_000;",
            // Hangs up right after the store got its last file, before setup waits for anything again.
            hangup: `const fs = process.getBuiltinModule("node:fs");
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (from.includes("worktree-setup-")) process.kill(process.pid, "SIGHUP");
};
process.getBuiltinModule("node:module").syncBuiltinESMExports();`,
            unreadable: `const fs = process.getBuiltinModule("node:fs");
const lstat = fs.lstatSync;
let failed = false;
fs.lstatSync = (path, options) => {
  if (failed || !String(path).endsWith(".modules.yaml")) return lstat(path, options);
  failed = true;
  throw new Error("EIO: i/o error, lstat .modules.yaml");
};
process.getBuiltinModule("node:module").syncBuiltinESMExports();`,
          };
          const runSetup = (repeat = false, cwd = worktree, attempt?: keyof typeof attempts) =>
            Effect.promise(
              () =>
                new Promise<{ success: boolean; output: string }>((resolve) => {
                  NodeChildProcess.execFile(
                    process.execPath,
                    attempt
                      ? [
                          "--input-type=module",
                          "-e",
                          `${attempts[attempt]} await import("./scripts/setup-worktree.ts");`,
                        ]
                      : setupCommand.split(" ").slice(1),
                    {
                      cwd,
                      env: {
                        ...env,
                        T3_TEST_REJECT_INSTALL: repeat ? "1" : "",
                      },
                    },
                    (error, stdout, stderr) =>
                      resolve({ success: !error, output: stdout + stderr }),
                  );
                }),
            );
          if (scenario === "a dead setup owner") {
            const child = yield* Effect.acquireRelease(
              Effect.promise(
                () =>
                  new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
                    const running = NodeChildProcess.spawn(
                      process.execPath,
                      [
                        "-e",
                        `
                  const fs = require("node:fs");
                  fs.mkdirSync(".t3", { recursive: true });
                  fs.mkdirSync(".t3/setup-owner-" + process.pid, { mode: 0o700 });
                  fs.writeFileSync(".t3/setup-running", process.pid + "\\n");
                  console.log("ready");
                  process.stdin.resume();
                `,
                      ],
                      { cwd: worktree, stdio: ["pipe", "pipe", "inherit"] },
                    );
                    running.stdout.once("data", () => resolve(running));
                    running.once("error", reject);
                    running.once("exit", () =>
                      reject(new Error("Setup owner quit before it was ready")),
                    );
                  }),
              ),
              (running) =>
                Effect.sync(() => {
                  running.stdin?.end();
                }),
            );
            const blocked = yield* runSetup();
            expect(blocked.success).toBe(false);
            expect(blocked.output).toContain("Another worktree setup");
            const claim = NodePath.join(worktree, ".t3", `setup-owner-${child.pid}`);
            expect(blocked.output).toContain(claim);
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  child.once("exit", () => resolve());
                  child.kill("SIGKILL");
                }),
            );
            const proof = NodePath.join(claim, "proof");
            const unknown = NodePath.join(claim, "unknown");
            yield* fs.writeFileString(proof, "pending publication");
            yield* fs.writeFileString(unknown, "keep");
            const refused = yield* runSetup();
            expect(refused.success).toBe(false);
            expect(refused.output).toContain(unknown);
            expect(yield* fs.readFileString(proof)).toBe("pending publication");
            expect(yield* fs.readFileString(unknown)).toBe("keep");
            yield* fs.remove(unknown);
          }
          if (scenario === "a reused setup owner pid") {
            // This live process stands for one that took the pid after the dead owner wrote.
            const claim = NodePath.join(worktree, ".t3", `setup-owner-${process.pid}`);
            const running = NodePath.join(worktree, ".t3/setup-running");
            yield* fs.makeDirectory(claim, { recursive: true });
            yield* fs.chmod(claim, 0o700);
            yield* fs.writeFileString(running, `${process.pid}\n`);
            const written = 946_684_800; // 2000-01-01, before this process started
            yield* Effect.promise(async () => {
              await NodeFSP.utimes(claim, written, written);
              await NodeFSP.utimes(running, written, written);
            });
          }
          const done = NodePath.join(worktree, ".t3/setup-done");
          const failed = NodePath.join(worktree, ".t3/setup-failed");
          const proof = (yield* command(worktree, [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "t3-setup-proof-v1",
          ])).stdout.trim();
          const interruptedInstall = scenario === "an interrupted install followed by two reruns";
          const preservedStage = NodePath.join(worktree, ".t3/setup-stage/repo/owner-sentinel.txt");
          const claimStream = NodePath.join(worktree, ".t3/setup-owner-2147483647:private");
          let deadClaim: string | undefined;
          if (interruptedInstall) {
            const interrupted = yield* runSetup(false, worktree, "interrupt");
            expect(interrupted.success).toBe(false);
            expect(yield* fs.readFileString(preservedStage)).toBe("keep");
            expect(yield* fs.exists(done)).toBe(false);
            expect(yield* fs.exists(proof)).toBe(false);
            const pid = (yield* fs.readFileString(
              NodePath.join(worktree, ".t3/setup-running"),
            )).trim();
            deadClaim = NodePath.join(worktree, ".t3", "setup-owner-" + pid);
            expect(yield* fs.exists(deadClaim)).toBe(true);
            yield* fs.makeDirectory(NodePath.join(worktree, ".t3/setup-owner-2147483647"));
            yield* Effect.promise(() => NodeFSP.writeFile(claimStream, "preserve"));
          }
          if (scenario === "a hangup during install") {
            // Its own process group stands for the terminal's foreground job, which closing the
            // terminal hangs up whole, as CodeShip does to a setup it stopped waiting for. The
            // pipe ends a surviving install itself, so cleanup does not need the setup to lead.
            const install = yield* processPipe;
            const running = yield* Effect.acquireRelease(
              Effect.sync(() =>
                NodeChildProcess.spawn(process.execPath, setupCommand.split(" ").slice(1), {
                  cwd: worktree,
                  detached: true,
                  env: { ...env, T3_TEST_HANG_INSTALL: install.path },
                  stdio: ["ignore", "pipe", "pipe"],
                }),
              ),
              // Ends a setup that ignored the hangup while it still leads its group.
              (child) => Effect.sync(() => ownProcessGroup(child, undefined).signal("SIGKILL")),
            );
            let output = "";
            const read = (chunk: Buffer) => (output += chunk.toString("utf8"));
            running.stdout.on("data", read);
            running.stderr.on("data", read);
            const closed = new Promise<number | null>((resolve, reject) => {
              running.once("error", reject);
              running.once("close", resolve);
            });
            yield* Effect.raceFirst(
              install.started,
              Effect.promise(() => closed).pipe(
                Effect.flatMap((code) =>
                  Effect.die(new Error(`Setup exited (${code}) before its install:\n${output}`)),
                ),
              ),
            );
            ownProcessGroup(running, undefined).signal("SIGHUP");
            const code = yield* Effect.promise(() => closed);
            yield* install.ended;
            expect(code, output).not.toBe(0);
            expect(output).toContain("Cancelled by SIGHUP.");
            expect(yield* fs.exists(done)).toBe(false);
          }
          // Installs under umask 077 filled both stores, so pnpm copies their packages into every worktree.
          // The main checkout names the store that this install does not use, and links a file of the other.
          const sharesStore =
            isLinuxHost &&
            (scenario === "standard setup only" ||
              scenario === "a hangup during install" ||
              scenario === "a dirty install input");
          const otherStore = NodePath.join(fixturePackageManager, "other-store");
          const linkedFile = NodePath.join(repo, "node_modules/private");
          // The store names a file by the SHA-512 of its content.
          const storedHash = Buffer.from(
            yield* Effect.promise(() =>
              crypto.subtle.digest("SHA-512", new TextEncoder().encode("package")),
            ),
          ).toString("hex");
          const storeEntries = (store: string) => {
            const files = NodePath.join(store, "files");
            const folder = NodePath.join(files, storedHash.slice(0, 2));
            return [files, folder, NodePath.join(folder, storedHash.slice(2))] as const;
          };
          if (sharesStore) {
            for (const store of [fixturePackageManager, otherStore]) {
              const [files, folder, file] = storeEntries(store);
              yield* fs.makeDirectory(folder, { recursive: true });
              yield* fs.writeFileString(file, "package", { mode: 0o600 });
              yield* fs.chmod(folder, 0o700);
              yield* fs.chmod(files, 0o700);
            }
            yield* fs.makeDirectory(NodePath.join(repo, "node_modules"), { recursive: true });
            yield* fs.writeFileString(
              NodePath.join(repo, "node_modules/.modules.yaml"),
              JSON.stringify({ storeDir: otherStore }),
            );
            yield* fs.link(storeEntries(fixturePackageManager)[2], linkedFile);
          }
          const opensStore = sharesStore && (process.umask() & 0o055) === 0;
          if (opensStore && scenario === "a hangup during install") {
            const stopped = yield* runSetup(false, worktree, "hangup");
            expect(stopped.success, stopped.output).toBe(false);
            expect(stopped.output).toContain("Cancelled by SIGHUP.");
            expect(yield* fs.exists(done)).toBe(false);
          }
          const noProofTime = scenario === "a setup with no time left for its proof";
          const setup = yield* runSetup(false, worktree, noProofTime ? "late" : undefined);
          expect(setup.success, setup.output).toBe(!race && !failFallback && !failStage);
          if (noProofTime) {
            expect(setup.output).toContain("The setup has no time left for this optional step.");
            expect(yield* fs.readFileString(installLog)).toBe("stage\n");
            expect(yield* fs.exists(NodePath.join(worktree, ".t3/setup-stage"))).toBe(false);
          }
          if (outsidePnpmfile)
            expect(setup.output).toContain(
              "The private install cannot be used: pnpm's workspace record names a pnpmfile outside the private copy.",
            );
          if (sharesStore) {
            const modesOf = (paths: readonly string[]) =>
              paths.map((path) => NodeFS.statSync(path).mode & 0o777);
            expect(modesOf(storeEntries(fixturePackageManager))).toEqual(
              opensStore ? [0o755, 0o755, 0o644] : [0o700, 0o700, 0o600],
            );
            expect(modesOf([...storeEntries(otherStore), linkedFile])).toEqual([
              0o700, 0o700, 0o600, 0o600,
            ]);
            if (opensStore && scenario === "standard setup only")
              expect(setup.output).toContain(
                `Let everyone read 3 private files and folders of the pnpm store ${fixturePackageManager}.`,
              );
            if (scenario === "a dirty install input") {
              // Nothing tells that this install used the store, or no time is left for it: setup succeeds.
              const [files] = storeEntries(fixturePackageManager);
              yield* fs.chmod(files, 0o700);
              for (const { attempt, keepRecord, says } of [
                { attempt: undefined, keepRecord: "1", says: "" },
                { attempt: "unreadable", keepRecord: "", says: "could not be checked: EIO" },
                { attempt: "late", keepRecord: "", says: "checked: The setup has no time left" },
              ] as const) {
                env.T3_TEST_KEEP_RECORD = keepRecord;
                const repeated = yield* runSetup(false, worktree, attempt);
                expect(repeated.success, repeated.output).toBe(true);
                if (opensStore) expect(repeated.output).toContain(says);
                expect(modesOf([files])).toEqual([0o700]);
              }
            }
          }
          if (
            scenario === "a build cache added after setup" &&
            isLinuxHost &&
            NodeFS.statfsSync(worktree).type === EXT_FILESYSTEM
          )
            expect(setup.output).toContain("1 of 1 checked packages are copies");
          if (missingStore) expect(setup.output).toContain("The pnpm store could not be checked: ");
          // Named steps come only from the running heartbeat, which keeps quiet steps inside the idle limit.
          if (scenario === "standard setup only")
            for (const step of [
              "Installing dependencies in a private copy",
              "Sealing the installed dependencies",
            ])
              expect(setup.output).toContain(`${step}.\n`);
          const setupStage = NodePath.join(worktree, ".t3/setup-stage");
          const leavePrivateClone = (terminal: string) =>
            Effect.gen(function* () {
              const copy = NodePath.join(setupStage, "repo");
              yield* command(worktree, ["clone", "--quiet", "--shared", "--", worktree, copy]);
              yield* command(copy, ["sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
              yield* command(copy, ["checkout", "--detach", "HEAD"]);
              if (failFallback) {
                const metadata = NodePath.join(copy, ".git");
                for (const name of yield* fs.readDirectory(metadata)) {
                  if (name !== "HEAD" && name !== "config")
                    yield* fs.remove(NodePath.join(metadata, name), { recursive: true });
                }
              }
              const modules = NodePath.join(copy, "node_modules");
              yield* fs.makeDirectory(modules);
              const dependency = NodePath.join(modules, "package.js");
              yield* fs.writeFileString(dependency, "installed");
              yield* fs.writeFileString(sentinel, "keep");
              yield* Effect.promise(() =>
                NodeFSP.symlink(repo, NodePath.join(modules, "outside"), "junction"),
              );
              yield* fs.writeFileString(terminal, yield* fs.readFileString(terminal));
              return dependency;
            });
          if (existingStage || interruptedInstall)
            expect(setup.output).toContain(
              NodePath.join(".t3", "setup-stage") + ". Attempting an in-place install.",
            );
          if (race) expect(setup.output).toContain("setup destinations changed");
          if (stageStream) {
            if (!failStage)
              expect(setup.output).toContain(
                "Windows worktree inspection failed (private-stream at repo/node_modules/.pnpm/example/node_modules/example/index.js)",
              );
            expect(setup.output).not.toContain("-EncodedCommand");
            expect(yield* fs.readFileString(installLog)).toBe(
              failStage ? "stage\n" : "stage\ninstall\n",
            );
            expect(yield* fs.exists(setupStage), setup.output).toBe(false);
            expect(
              yield* fs.readFileString(NodePath.join(fixturePackageManager, "shared.js")),
            ).toBe("shared");
            if (failStage) {
              expect(yield* fs.readFileString(failed)).toContain("failed private install");
              expect(yield* fs.exists(done)).toBe(false);
              return;
            }
            if (failFallback) {
              expect(yield* fs.readFileString(failed)).toContain("failed fallback");
              expect(yield* fs.exists(done)).toBe(false);
              yield* leavePrivateClone(failed);
              yield* command(worktree, ["commit", "--allow-empty", "-m", "Advance before retry"]);
              const retry = yield* runSetup();
              expect(retry.success).toBe(false);
              expect(yield* fs.readFileString(installLog)).toBe("stage\ninstall\nstage\ninstall\n");
              expect(yield* fs.exists(setupStage), retry.output).toBe(false);
              expect(yield* fs.readFileString(sentinel)).toBe("keep");
              return;
            }
          }
          expect(yield* fs.exists(done)).toBe(!race);
          const inPlace =
            existingStage ||
            outsidePnpmfile ||
            stageStream ||
            interruptedInstall ||
            scenario === "two in-place reruns" ||
            scenario === "a real dotenv file" ||
            scenario === "a dirty install input";
          expect(yield* fs.exists(proof)).toBe(
            !race && !noProofTime && (!inPlace || isWindowsHost),
          );
          const expectLocalReceipt = () =>
            Effect.gen(function* () {
              const receipt = JSON.parse(yield* fs.readFileString(proof));
              expect(receipt.inPlace).toBe(true);
              expect(yield* fs.readFileString(done)).toBe(receipt.marker);
              expect(yield* fs.exists(failed)).toBe(false);
            });
          if (isWindowsHost && inPlace) yield* expectLocalReceipt();
          if (!race) {
            const state = JSON.parse(
              yield* fs.readFileString(
                NodePath.join(worktree, "node_modules/.pnpm-workspace-state-v1.json"),
              ),
            );
            expect(Object.keys(state.projects)).toEqual([
              worktree,
              NodePath.join(worktree, "apps/server"),
            ]);
            expect(state.pnpmfiles).toEqual([NodePath.join(worktree, ".pnpmfile.cjs")]);
            const layout = JSON.parse(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/.modules.yaml")),
            );
            expect(layout.virtualStoreDir).toBe(
              isWindowsHost ? NodePath.join(worktree, "node_modules/.pnpm") : ".pnpm",
            );
          }
          if (!race && isWindowsHost) {
            const slashed = worktree.split(NodePath.sep).join("/");
            const mounted = `/mnt/${slashed[0]!.toLowerCase()}${slashed.slice(2)}`;
            for (const folder of ["node_modules/.bin", "apps/server/node_modules/.bin"])
              expect(yield* fs.readFileString(NodePath.join(worktree, folder, "example.ps1"))).toBe(
                [worktree, slashed, mounted].join("\n"),
              );
          }
          if (scenario === "a dirty install input")
            expect(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/seen-input.cjs")),
            ).toBe("use live checkout");
          if (!race && !isWindowsHost)
            expect(yield* fs.readFileString(worktreeEnv)).toBe(
              scenario === "a real dotenv file" ? "local-value" : "example-main-value",
            );
          const dependency = NodePath.join(
            worktree,
            "node_modules/.pnpm/example/node_modules/example",
          );
          const sibling = NodePath.join(NodePath.dirname(worktree), "other");
          const abandonedClaim = NodePath.join(worktree, ".t3/setup-owner-2147483647");
          const privateStream = NodePath.join(
            worktree,
            scenario === "a private directory stream"
              ? "node_modules:private"
              : scenario === "a tracked stream on repeat"
                ? "tracked.txt:Zone.Identifier"
                : "tracked.txt:private",
          );
          const dependencyAcl = (...args: string[]) =>
            Effect.promise(
              () =>
                new Promise<string>((resolve, reject) => {
                  NodeChildProcess.execFile(
                    NodePath.join(process.env.SystemRoot!, "System32", "icacls.exe"),
                    [NodePath.join(dependency, "index.js"), ...args],
                    { windowsHide: true },
                    (error, stdout) => {
                      if (error) reject(new Error(`Fixture ACL command failed (${error.code})`));
                      else resolve(stdout);
                    },
                  );
                }),
            );
          let customAcl: string | undefined;
          let refreshedInputs = false;
          switch (scenario) {
            case "a completed setup with a leftover stage": {
              const locked = yield* leavePrivateClone(done);
              const stopped = yield* withLockedWindowsFile(locked, runSetup(true));
              expect(stopped.success, stopped.output).toBe(true);
              expect(yield* fs.readFileString(locked)).toBe("installed");
              const receipt = NodePath.join(worktree, ".t3/setup-stage-cleanup");
              expect(yield* fs.exists(receipt), stopped.output).toBe(true);
              // Enumeration order is unspecified. Simulate losing the clone metadata first.
              yield* fs.remove(NodePath.join(setupStage, "repo/.git"), {
                recursive: true,
                force: true,
              });
              const late = NodePath.join(setupStage, "repo/new-owner-file.txt");
              yield* fs.writeFileString(late, "keep");
              const held = yield* runSetup(true);
              expect(held.success, held.output).toBe(true);
              expect(held.output).toContain("stage-entry-changed");
              expect(yield* fs.readFileString(late)).toBe("keep");
              yield* fs.remove(late);
              const repeated = yield* withLockedWindowsFile(receipt, runSetup(true));
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(setupStage), repeated.output).toBe(false);
              expect(repeated.output).toContain("Removed dependency stage at");
              expect(repeated.output).not.toContain("Preserving dependency stage at");
              expect(yield* fs.exists(receipt)).toBe(true);
              const finished = yield* runSetup(true);
              expect(finished.success, finished.output).toBe(true);
              expect(yield* fs.exists(receipt), finished.output).toBe(false);
              expect(yield* fs.readFileString(sentinel)).toBe("keep");
              break;
            }
            case "a dirty lock on repeat":
            case "a dirty manifest on repeat":
            case "an ignored override on repeat":
            case "a committed lock change": {
              const [name, contents] =
                scenario === "a dirty manifest on repeat"
                  ? ["pnpm-workspace.yaml", "packages:\n  - apps/*\n\n# update\n"]
                  : scenario === "an ignored override on repeat"
                    ? [".npmrc", "node-linker=isolated\n"]
                    : ["pnpm-lock.yaml", "lockfileVersion: 9\n# update\n"];
              yield* fs.writeFileString(NodePath.join(worktree, name), contents);
              if (scenario === "a committed lock change") {
                yield* command(worktree, ["add", "--", name]);
                yield* command(worktree, ["commit", "-m", "Change the lockfile"]);
                yield* command(repo, ["merge", "--ff-only", "feature"]);
              }
              const repeated = yield* runSetup();
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.readFileString(installLog)).toBe("stage\ninstall\n");
              expect(
                JSON.parse(
                  yield* fs.readFileString(
                    NodePath.join(worktree, "node_modules/seen-inputs.json"),
                  ),
                )[name],
              ).toBe(contents);
              yield* expectLocalReceipt();
              refreshedInputs = true;
              break;
            }
            case "an existing stage junction":
            case "two in-place reruns":
            case "an interrupted install followed by two reruns": {
              const priorInstalls = interruptedInstall ? "stage\ninstall\n" : "install\n";
              const reruns = interruptedInstall || existingStage ? 1 : 2;
              for (let i = 0; i < reruns; i++) {
                const repeated = yield* runSetup();
                expect(repeated.success, repeated.output).toBe(true);
                yield* expectLocalReceipt();
              }
              expect(yield* fs.readFileString(installLog)).toBe(
                priorInstalls + "install\n".repeat(reruns),
              );
              if (deadClaim) expect(yield* fs.exists(deadClaim)).toBe(false);
              if (interruptedInstall) expect(yield* fs.readFileString(preservedStage)).toBe("keep");
              if (interruptedInstall)
                expect(yield* Effect.promise(() => NodeFSP.readFile(claimStream, "utf8"))).toBe(
                  "preserve",
                );
              break;
            }
            case "an unrelated source edit on repeat": {
              yield* fs.writeFileString(NodePath.join(worktree, "tracked.txt"), "preserve\n");
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.readFileString(installLog)).toBe("stage\n");
              expect(yield* fs.readFileString(NodePath.join(worktree, "tracked.txt"))).toBe(
                "preserve\n",
              );
              break;
            }
            case "a tracked stream on repeat": {
              yield* Effect.promise(() => NodeFSP.writeFile(privateStream, "keep"));
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              break;
            }
            case "a crashed setup publication": {
              yield* fs.makeDirectory(abandonedClaim);
              yield* fs.writeFileString(
                NodePath.join(abandonedClaim, "proof"),
                "unrecognized data",
              );
              yield* Effect.promise(() =>
                NodeFSP.link(done, NodePath.join(abandonedClaim, "done")),
              );
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              break;
            }
            case "a custom dependency ACL": {
              const inheritedAcl = yield* dependencyAcl();
              yield* dependencyAcl("/grant", "*S-1-1-0:(RX)");
              customAcl = yield* dependencyAcl();
              expect(customAcl !== inheritedAcl).toBe(true);
              break;
            }
            case "an external junction":
              yield* fs.writeFileString(sentinel, "keep");
              yield* Effect.promise(() =>
                NodeFSP.symlink(
                  repo,
                  NodePath.join(worktree, "node_modules", "external"),
                  "junction",
                ),
              );
              break;
            case "a private file stream":
            case "a private directory stream":
              yield* Effect.promise(() => NodeFSP.writeFile(privateStream, "keep"));
              break;
            case "idle dependencies removed after saving a build cache":
            case "a build cache added after setup": {
              const cache = NodePath.join(worktree, "node_modules/.vite-temp");
              yield* fs.makeDirectory(cache);
              yield* fs.writeFileString(NodePath.join(cache, "bundle.txt"), "built after setup");
              break;
            }
            case "standard setup only":
            case "a hangup during install":
            case "an unpublished success marker": {
              if (isWindowsHost && scenario === "standard setup only") {
                yield* command(repo, ["worktree", "add", "-b", "other", sibling]);
                const second = yield* runSetup(false, sibling);
                expect(second.success, second.output).toBe(true);
                const shared = (checkout: string) =>
                  Effect.promise(() =>
                    NodeFSP.stat(NodePath.join(checkout, "node_modules/shared.js")),
                  );
                const firstFile = yield* shared(worktree);
                expect(firstFile.nlink).toBeGreaterThanOrEqual(3);
                expect((yield* shared(sibling)).ino).toBe(firstFile.ino);
              }
              if (scenario === "an unpublished success marker") yield* fs.remove(done);
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(done)).toBe(true);
              break;
            }
            case "a prior proof without dependencies": {
              for (const name of ["node_modules", "apps/server/node_modules", ".env"])
                yield* fs.remove(NodePath.join(worktree, name), { recursive: true });
              const repeated = yield* runSetup();
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(proof)).toBe(true);
              break;
            }
            case "an unknown proof directory with saved ignored files":
              yield* fs.remove(proof);
              yield* fs.makeDirectory(proof);
              yield* fs.writeFileString(NodePath.join(proof, "owner.txt"), "preserve this");
              break;
            case "an added dependency file": {
              yield* fs.writeFileString(NodePath.join(dependency, "local.js"), "added");
              const repeated = yield* runSetup(true);
              expect(repeated.success).toBe(false);
              expect(repeated.output).toContain("Installed files changed");
              break;
            }
            case "an edited dependency file": {
              const file = NodePath.join(dependency, "index.js");
              const original = yield* fs.stat(file);
              yield* fs.writeFileString(file, "edited");
              if (Option.isSome(original.atime) && Option.isSome(original.mtime))
                yield* fs.utimes(file, original.atime.value, original.mtime.value);
              break;
            }
            case "a replaced done marker":
              yield* fs.remove(done);
              yield* fs.writeFileString(done, "");
              break;
            case "a changed proof":
              yield* fs.writeFileString(proof, "{}");
              break;
            case "a legacy done marker":
              yield* fs.remove(proof);
              break;
            case "a missing dotenv source":
              yield* fs.remove(mainEnv);
              break;
            case "a retargeted dependency symlink": {
              const link = NodePath.join(worktree, "node_modules/example");
              yield* fs.remove(link);
              yield* fs.symlink("missing-target", link);
              break;
            }
          }
          const ignoredDirectories = ["apps/server/node_modules/"];
          if (!race) ignoredDirectories.push("node_modules/");
          for (const directory of ignoredDirectories)
            expect(yield* fs.exists(NodePath.join(worktree, directory))).toBe(true);
          // The release path performs the full status scan itself.
          const { stdout } = yield* command(worktree, [
            "check-ignore",
            "--",
            ...ignoredDirectories,
          ]);
          expect(stdout.trim().split(/\r?\n/)).toEqual(ignoredDirectories);
          const runId = RunId.make("finished-setup");
          const owner = shell({
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(0),
          });
          fixture.setThreads([owner]);
          const queue = queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: worktree,
            durableRef: "refs/heads/main",
            ...(scenario === "an unknown proof directory with saved ignored files"
              ? { saveIgnored: true }
              : {}),
          });
          const alias = NodePath.join(worktree, "apps/server/node_modules/hardlinked.txt");
          const linked = inPlace && !isWindowsHost;
          if (linked) {
            const before = yield* fixture.ownershipStore.getWorkspace(worktree);
            const hold = yield* Effect.flip(queue);
            expect(hold.message).toContain(
              'unverified hard links at "apps/server/local-source.txt"',
            );
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toEqual(before);
            expect(yield* fs.readFileString(alias)).toBe("linked package source");
            // Exercise the same setup hold when the installer creates its alias after queueing.
            yield* fs.remove(alias);
          }
          const { savedFiles } = yield* queue;
          if (linked)
            yield* fs.link(NodePath.join(worktree, "apps/server/local-source.txt"), alias);
          const expiredCache = scenario === "idle dependencies removed after saving a build cache";
          if (scenario === "idle dependencies removed after queueing" || expiredCache) {
            const receipt = (yield* fixture.ownershipStore.getWorkspace(worktree))!.requestJson!;
            const request = yield* decodeReleaseRequest(receipt);
            if (expiredCache) {
              expect(request.savedSetupExtras).toBe(true);
              expect(savedFiles).toBeDefined();
            } else {
              expect(request.requiresSetupProof).toBe(true);
              expect(savedFiles).toBeUndefined();
            }
            for (const directory of ignoredDirectories)
              yield* fs.remove(NodePath.join(worktree, directory), { recursive: true });
          }
          if (scenario === "a locked installed file during release") {
            const receipt = (yield* fixture.ownershipStore.getWorkspace(worktree))!.requestJson!;
            expect((yield* decodeReleaseRequest(receipt)).requiresSetupProof).toBe(true);
            const cleanup = fixture.service.runNow;
            const stopped = (yield* cleanup).entries[0];
            expect(
              markerRemoved,
              `Lock must interrupt removal after the setup marker: ${stopped?.reason}`,
            ).toBe(true);
            expect(stopped?.outcome, stopped?.reason).toBe("failed");
            injectLocked = false;
            const remaining = (yield* fs.exists(stage)) ? stage : worktree;
            const late = NodePath.join(remaining, "node_modules", "new-owner-file.txt");
            yield* fs.writeFileString(late, "keep user data");
            yield* cleanup;
            expect(yield* fs.readFileString(late)).toBe("keep user data");
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toMatchObject({
              state: "quarantined",
              releaseStage: "releasing",
              requestJson: receipt,
            });
            yield* fs.remove(late);
            const retried = yield* cleanup;
            expect(
              yield* fs.exists(worktree),
              `Retry must finish the interrupted release: ${retried.entries[0]?.reason}`,
            ).toBe(false);
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toMatchObject({
              state: "released",
              releaseStage: "released",
              requestJson: receipt,
            });
            return;
          }
          const released =
            scenario === "standard setup only" ||
            missingStore ||
            scenario === "a completed setup with a leftover stage" ||
            expiredCache ||
            scenario === "idle dependencies removed after queueing" ||
            scenario === "a dead setup owner" ||
            scenario === "a reused setup owner pid" ||
            scenario === "a build cache added after setup" ||
            scenario === "an unpublished success marker" ||
            scenario === "a hangup during install" ||
            scenario === "a prior proof without dependencies";
          const result = (yield* fixture.service.runNow).entries[0];
          expect(result).toMatchObject(
            released
              ? { outcome: "removed", reason: "Owner released the completed run" }
              : {
                  outcome: "kept",
                  reason:
                    existingStage || interruptedInstall
                      ? "Worktree has a preserved setup stage"
                      : race ||
                          inPlace ||
                          refreshedInputs ||
                          noProofTime ||
                          scenario === "a legacy done marker" ||
                          scenario === "an unrelated source edit on repeat"
                        ? "Worktree contains tracked, untracked or ignored local data"
                        : scenario === "a changed proof" ||
                            scenario === "an unknown proof directory with saved ignored files"
                          ? "Worktree setup metadata requires its owner (Unrecognized setup proof)"
                          : scenario === "a private file stream" ||
                              scenario === "a tracked stream on repeat"
                            ? "Windows worktree contains data or filesystem entries that could not be verified (private-stream at tracked.txt)"
                            : scenario === "a private directory stream"
                              ? "Windows worktree contains data or filesystem entries that could not be verified (private-stream at node_modules)"
                              : scenario === "a custom dependency ACL"
                                ? "Windows worktree contains data or filesystem entries that could not be verified (explicit-ace at node_modules/.pnpm/example/node_modules/example/index.js)"
                                : scenario === "an external junction"
                                  ? "Standard setup output changed or could not be verified (Dependency links outside the worktree)"
                                  : "Standard setup output changed or could not be verified",
                },
          );
          expect(yield* fs.exists(worktree)).toBe(!released);
          expect(
            (yield* fixture.ownershipStore.getWorkspace(worktree))?.releaseStage === "released",
          ).toBe(released);
          const registrations = (yield* command(repo, ["worktree", "list", "--porcelain"])).stdout;
          expect(registrations.includes(worktree.split(NodePath.sep).join("/"))).toBe(!released);
          if (!isWindowsHost && scenario !== "a missing dotenv source") {
            expect(yield* fs.readFileString(mainEnv)).toBe("example-main-value");
          }
          if (scenario === "a build cache added after setup" || expiredCache)
            expect(
              yield* fs.readFileString(
                NodePath.join(savedFiles!, "node_modules/.vite-temp/bundle.txt"),
              ),
            ).toBe("built after setup");
          if (
            scenario === "standard setup only" ||
            expiredCache ||
            scenario === "idle dependencies removed after queueing" ||
            scenario === "a build cache added after setup"
          ) {
            yield* command(repo, ["worktree", "add", worktree, "feature"]);
            const followUp = yield* runSetup();
            expect(followUp.success, followUp.output).toBe(true);
            expect(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/example/index.js")),
            ).toBe("module");
            if (isWindowsHost && scenario === "standard setup only")
              expect(
                yield* fs.readFileString(NodePath.join(sibling, "node_modules/example/index.js")),
              ).toBe("module");
          }
          if (scenario === "an external junction" || existingStage)
            expect(yield* fs.readFileString(sentinel)).toBe("keep");
          if (outsidePnpmfile) expect(yield* fs.readFileString(outsideConfig)).toBe("preserve");
          if (existingStage)
            expect(yield* fs.realPath(NodePath.join(worktree, ".t3/setup-stage"))).toBe(repo);
          if (scenario === "a crashed setup publication") {
            expect(yield* fs.readFileString(NodePath.join(abandonedClaim, "proof"))).toBe(
              "unrecognized data",
            );
            expect(yield* fs.readFileString(NodePath.join(abandonedClaim, "done"))).toBe(
              yield* fs.readFileString(done),
            );
          }
          if (customAcl !== undefined) {
            expect((yield* dependencyAcl()) === customAcl).toBe(true);
            expect(yield* fs.readFileString(NodePath.join(dependency, "index.js"))).toBe("module");
          }
          if (
            scenario === "a private file stream" ||
            scenario === "a private directory stream" ||
            scenario === "a tracked stream on repeat"
          )
            expect(yield* Effect.promise(() => NodeFSP.readFile(privateStream, "utf8"))).toBe(
              "keep",
            );
          if (scenario === "an unknown proof directory with saved ignored files")
            expect(yield* fs.readFileString(NodePath.join(proof, "owner.txt"))).toBe(
              "preserve this",
            );
          if (scenario === "an added dependency file")
            expect(yield* fs.readFileString(NodePath.join(dependency, "local.js"))).toBe("added");
          if (scenario === "an edited dependency file")
            expect(yield* fs.readFileString(NodePath.join(dependency, "index.js"))).toBe("edited");
          if (race)
            expect(
              yield* fs.readFileString(
                NodePath.join(worktree, "apps/server/node_modules/local.js"),
              ),
            ).toBe("added during setup");
        }).pipe(
          Effect.provideServiceEffect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, (git) => ({
              ...git,
              execute: (input) =>
                input.operation === "cleanup-test" &&
                input.args[0] === "status" &&
                input.args.includes("--ignored=matching")
                  ? Effect.die(new Error("The setup fixture ran a redundant ignored-file scan."))
                  : git.execute(input),
            })),
          ),
          Effect.provideService(
            HostProcess.Platform,
            windowsRemoval || scenario === "a locked installed file during release"
              ? "win32"
              : HostProcess.Platform.defaultValue(),
          ),
        ),
      ),
  );
});
