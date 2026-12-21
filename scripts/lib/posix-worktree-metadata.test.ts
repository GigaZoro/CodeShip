// @effect-diagnostics nodeBuiltinImport:off -- The metadata inspector runs before dependencies are installed.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { setupCheck } from "./worktree-setup-progress.ts";
import { matchesSetupFiles, sealSetupTrees } from "./worktree-setup-proof.ts";

const inspector = vi.hoisted(() => ({ timesOut: false, beforeTimeout: () => {} }));

// The inspector's own limit is 3 minutes; this gives its caller the error Node reports when the
// limit kills the inspector.
vi.mock("node:child_process", async (importOriginal) => {
  const NodeUtil = await import("node:util");
  const actual = await importOriginal<typeof import("node:child_process")>();
  const run = NodeUtil.promisify(actual.execFile);
  const execFile = Object.assign(
    (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args),
    {
      [NodeUtil.promisify.custom]: (...args: Parameters<typeof run>) =>
        inspector.timesOut && args[0] === "/usr/bin/python3"
          ? (inspector.beforeTimeout(),
            Promise.reject(
              Object.assign(new Error("Command failed: /usr/bin/python3"), {
                killed: true,
                signal: "SIGTERM",
              }),
            ))
          : run(...args),
    },
  );
  return { ...actual, execFile };
});

afterEach(() => {
  inspector.timesOut = false;
  inspector.beforeTimeout = () => {};
});

const installedDependencies = async (prefix: string) => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix)),
  );
  onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  await NodeFSP.mkdir(NodePath.join(root, "node_modules/package"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(root, "node_modules/package/index.js"), "");
  return root;
};

it.skipIf(isWindowsHost)(
  "reports a dependency check whose metadata inspection timed out instead of changed files",
  async () => {
    const root = await installedDependencies("setup-inspection-timeout-");
    const signal = AbortSignal.timeout(30_000);
    const proof = {
      root,
      checkout: "v2/2/3/4/5/6",
      head: "a".repeat(40),
      links: [],
      marker: "3fde450a-8182-405c-aab1-551634a00013\n",
      ...(await sealSetupTrees(root, ["node_modules"], signal)),
    };
    expect(await matchesSetupFiles(proof, root, signal)).toBe(true);

    inspector.timesOut = true;
    const checked = setupCheck("Checking the installed dependencies", (stepSignal) =>
      matchesSetupFiles(proof, root, stepSignal),
    );

    await expect(checked).rejects.toThrow("POSIX metadata inspection timed out");
  },
);

it.skipIf(isWindowsHost)(
  "seals installed dependencies without POSIX metadata when its inspection times out",
  async () => {
    const root = await installedDependencies("setup-seal-timeout-");
    inspector.timesOut = true;

    const sealed = await sealSetupTrees(root, ["node_modules"], AbortSignal.timeout(30_000));

    expect({ modules: Object.keys(sealed.modules), metadata: sealed.posixMetadataV1 }).toEqual({
      modules: ["node_modules"],
      metadata: undefined,
    });
  },
);

it.skipIf(isWindowsHost)("fails a seal whose own time limit ended its inspection", async () => {
  const root = await installedDependencies("setup-seal-stopped-");
  const seal = new AbortController();
  inspector.timesOut = true;
  inspector.beforeTimeout = () =>
    seal.abort(new DOMException("The seal ran out of time.", "TimeoutError"));

  const sealed = sealSetupTrees(root, ["node_modules"], seal.signal);

  await expect(sealed).rejects.toThrow("The seal ran out of time.");
});
