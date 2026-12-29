// @effect-diagnostics nodeBuiltinImport:off - fixture repositories are built with real Git calls and files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { onTestFinished, vi } from "vite-plus/test";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";

/** A repository on `main` with the Git settings of no one. `commit` writes a file, or deletes it for null. */
export function fixtureRepository() {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  for (const role of ["AUTHOR", "COMMITTER"]) {
    vi.stubEnv(`GIT_${role}_NAME`, "Fixture");
    vi.stubEnv(`GIT_${role}_EMAIL`, "fixture@example.invalid");
  }
  const home = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-probe-")));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  const root = NodePath.join(home, "repository");
  NodeFS.mkdirSync(root);
  const run = (args: ReadonlyArray<string>, input?: string) =>
    NodeChildProcess.execFileSync("git", ["-c", "maintenance.auto=false", ...args], {
      cwd: root,
      encoding: "utf8",
      input,
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      ...GIT_CALL_LIMITS,
    }).trim();
  const git = (...args: ReadonlyArray<string>) => run(args);
  const commit = (files: Readonly<Record<string, string | null>>) => {
    for (const [file, text] of Object.entries(files)) {
      const target = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      if (text === null) NodeFS.rmSync(target);
      else NodeFS.writeFileSync(target, text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "change files");
    return git("rev-parse", "HEAD");
  };
  /** Puts `count` commits that each add a file on `branch`. */
  const fill = (branch: string, count: number) => {
    const commits = Array.from({ length: count }, (_, index) => [
      `commit refs/heads/${branch}`,
      "committer Fixture <fixture@example.invalid> now",
      "data 6",
      "filler",
      ...(index === 0 ? [`from refs/heads/${branch}^0`] : []),
      `M 100644 inline filler/${index}.txt`,
      "data 0",
      "",
    ]);
    run(
      ["fast-import", "--quiet", "--date-format=now"],
      commits
        .flat()
        .map((line) => `${line}\n`)
        .join(""),
    );
  };
  const state = () => [
    git("for-each-ref"),
    git("status", "--porcelain=v2", "--branch", "--ignored"),
    git("count-objects", "-v"),
    NodeFS.readFileSync(NodePath.join(root, ".git/index")).toString("hex"),
  ];
  git("init", "-q", "-b", "main");
  return { home, root, git, commit, fill, state };
}

export interface GitCall {
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
}

/** Node's services, which also add each Git call to `gitCalls`. */
export const servicesRecording = (gitCalls: Array<GitCall>) => {
  const spawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return real.spawn(command);
        const { stdin } = command.options;
        const text = Stream.isStream(stdin)
          ? Stream.mkString(Stream.decodeText(stdin))
          : Effect.succeed("");
        return Effect.flatMap(text, (read) => {
          gitCalls.push({ args: command.args.map(String), stdin: read });
          return real.spawn(command);
        });
      });
    }),
  );
  return Layer.provideMerge(spawner, NodeServices.layer);
};
