// @effect-diagnostics nodeBuiltinImport:off -- The setup proof scanner reads real files in a worker.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, onTestFinished } from "vite-plus/test";
import { sealSetupTrees } from "./worktree-setup-proof.ts";

// A release refusal shows only a reason its thrower marked as safe, and anything else as
// "unexpected error". A plain Error in one of these files would hide a failure the code knows.
it.each([
  "./worktree-setup-proof.ts",
  "../../apps/server/src/workspace/setupCacheBackup.ts",
  "../../apps/server/src/workspace/worktreeBackup.ts",
])("%s throws no failure that a release refusal cannot name", async (file) => {
  const source = await NodeFSP.readFile(new URL(file, import.meta.url), "utf8");
  expect(source).toContain("checkError(");
  expect(source.match(/\bnew Error\(.*/g) ?? []).toEqual([]);
});

it("keeps the safe reason of a failure thrown inside the setup proof worker", async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "check-error-worker-")),
  );
  onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  await NodeFSP.writeFile(NodePath.join(root, "node_modules"), "not a directory");
  await expect(
    sealSetupTrees(root, ["node_modules"], AbortSignal.timeout(30_000)),
  ).rejects.toMatchObject({ safeReason: "Setup output root is not a directory" });
});
