// @effect-diagnostics nodeBuiltinImport:off -- writes a fixture folder for tests outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as HostProcess from "../HostProcess.ts";
import { layerHeldProcessGroups } from "../processGroup.ts";
import { endingWindowsTrees } from "../windowsProcessTree.ts";

/**
 * A run takes 2 to 9 s. While one Mac stalled every process for some minutes, runs took up to 57 s.
 */
const TEST_TIMEOUT_MS = 180_000;
/** For Vitest to close its browser, which leads a process group of its own. */
const STOP_GRACE = "5 seconds";

interface NestedVitestResult {
  readonly folder: string;
  readonly status: number;
  /** What the run printed, without colors. */
  readonly terminal: string;
}

interface NestedVitestOptions {
  /** The package whose installed vite-plus runs the fixtures, the only package they can import. */
  readonly packageDir: string;
  /** Fixture files by name, with the run's Vite config. */
  readonly files: Readonly<Record<string, string>>;
  readonly args?: ReadonlyArray<string>;
}

/**
 * One Vitest run on fixture files, shared by a file's tests. Call it at the file's top level, where it
 * sets their time limit, and `run` from a test, not a hook: only a test's signal ends the run and says
 * what its processes were doing (`timeoutReport.ts`). The other tests then fail with the same reason.
 */
export const nestedVitest = ({ packageDir, files, args = [] }: NestedVitestOptions) => {
  vi.setConfig({ testTimeout: TEST_TIMEOUT_MS });
  const ended = new AbortController();
  let folder: string | undefined;
  let running: Promise<NestedVitestResult> | undefined;

  const start = async (testSignal: AbortSignal): Promise<NestedVitestResult> => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-nested-vitest-")),
    );
    folder = root;
    for (const [name, content] of Object.entries(files)) {
      NodeFS.writeFileSync(NodePath.join(root, name), content);
    }
    const vitePlus = NodeFS.realpathSync(NodePath.join(packageDir, "node_modules/vite-plus"));
    NodeFS.mkdirSync(NodePath.join(root, "node_modules"));
    // Not the whole node_modules: pnpm's links in it are relative, and through a junction Windows
    // resolves those against this folder.
    NodeFS.symlinkSync(vitePlus, NodePath.join(root, "node_modules/vite-plus"), "junction");

    const printed = { stdout: "", stderr: "" };
    const terminal = () =>
      NodeUtil.stripVTControlCharacters(`${printed.stdout}\n${printed.stderr}`).trim();
    const signal = AbortSignal.any([testSignal, ended.signal]);
    const run = Effect.gen(function* () {
      const spawner = endingWindowsTrees(
        yield* ChildProcessSpawner.ChildProcessSpawner,
        yield* HostProcess.Platform,
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          // Vitest's own choice of reporter differs under an agent and in a GitHub job, where it
          // would add the fixtures' failures to the job's summary.
          [NodePath.join(vitePlus, "bin/vp"), "test", "run", "--reporter=default", ...args],
          { cwd: root, extendEnv: true, stdin: "ignore", forceKillAfter: STOP_GRACE },
        ),
      );
      const read = (name: "stdout" | "stderr") =>
        child[name].pipe(
          Stream.decodeText(),
          Stream.runForEach((text) =>
            Effect.sync(() => {
              printed[name] += text;
            }),
          ),
        );
      const [status] = yield* Effect.all([child.exitCode, read("stdout"), read("stderr")], {
        concurrency: "unbounded",
      });
      return status;
    }).pipe(
      Effect.scoped,
      Effect.provide(layerHeldProcessGroups.pipe(Layer.provideMerge(NodeServices.layer))),
    );
    try {
      return {
        folder: root,
        status: await Effect.runPromise(run, { signal }),
        terminal: terminal(),
      };
    } catch (cause) {
      const reason = signal.aborted ? signal.reason : cause;
      const [why] = String(reason instanceof Error ? reason.message : reason).split("\n");
      throw new Error(`The nested Vitest run was stopped: ${why}\nIt had printed:\n${terminal()}`, {
        cause,
      });
    }
  };

  return {
    run: (signal: AbortSignal): Promise<NestedVitestResult> => (running ??= start(signal)),
    /** Ends a run still going, waits until its processes are gone and deletes the folder. */
    end: async (): Promise<void> => {
      ended.abort(new Error("its test file ended"));
      await running?.catch(() => {});
      if (folder) NodeFS.rmSync(folder, { recursive: true, force: true });
    },
  };
};
