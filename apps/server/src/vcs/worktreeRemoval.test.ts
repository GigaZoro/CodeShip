// @effect-diagnostics nodeBuiltinImport:off -- These tests change a folder between two steps of a read, as another process would.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { WorktreeMetadata } from "./worktreeRemoval.ts";

/** Acts right after the read looked at the folder that holds the file. */
class WatchedMetadata extends WorktreeMetadata {
  readonly #act: () => Promise<unknown>;
  constructor(act: () => Promise<unknown>) {
    super();
    this.#act = act;
  }
  override async observe(path: string, kind: "file" | "directory") {
    const observed = await super.observe(path, kind);
    if (kind === "directory") await this.#act();
    return observed;
  }
}

let root = "";
let folder = "";
let file = "";
beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "worktree-metadata-"));
  folder = NodePath.join(root, "logs");
  file = NodePath.join(folder, "HEAD");
  await NodeFSP.mkdir(folder);
  await NodeFSP.writeFile(file, "content");
});
afterEach(() => NodeFSP.rm(root, { recursive: true, force: true }));

it("refuses a file whose folder was replaced during the read", async () => {
  const metadata = new WatchedMetadata(async () => {
    await NodeFSP.rename(folder, NodePath.join(root, "original"));
    await NodeFSP.mkdir(folder);
    await NodeFSP.writeFile(file, "content");
  });

  expect(await metadata.readRegularMetadataFile(file, 1024)).toEqual({ kind: "not-regular" });
});

it("reads a file while Git writes another one in its folder", async () => {
  const metadata = new WatchedMetadata(() =>
    NodeFSP.writeFile(NodePath.join(folder, "HEAD.lock"), ""),
  );

  expect(await metadata.readRegularMetadataFile(file, 1024)).toEqual({
    kind: "ok",
    bytes: Buffer.from("content"),
  });
});
