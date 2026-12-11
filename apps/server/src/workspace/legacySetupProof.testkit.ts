// @effect-diagnostics nodeBuiltinImport:off -- Recreate the persisted POSIX receipt using the original byte encoding.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isDarwinHost } from "@t3tools/shared/testing/hostPlatform";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const stat = (file: string) => NodeFSP.lstat(file, { bigint: true });
type FileStat = Awaited<ReturnType<typeof stat>>;

async function provenance(file: string) {
  if (isDarwinHost) {
    const names = await run("/usr/bin/xattr", [file]);
    if (names.stdout.split("\n").includes("com.apple.provenance")) {
      const data = await run("/usr/bin/xattr", ["-px", "com.apple.provenance", file]);
      return Buffer.from(data.stdout.replace(/\s/g, ""), "hex");
    }
  }
  return Buffer.alloc(0);
}

function metadataDigest(...fields: Array<string | Buffer>) {
  const hash = NodeCrypto.createHash("sha256");
  for (const field of fields) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(Buffer.byteLength(field));
    hash.update(length).update(field);
  }
  return hash.digest("hex");
}

export async function writeLegacySetupProof(
  checkout: string,
  project: string,
  admin: string,
  head: string,
) {
  const modules = NodePath.join(checkout, "node_modules");
  const installed = NodePath.join(modules, "installed.js");
  const markerDir = NodePath.join(checkout, ".t3");
  const done = NodePath.join(markerDir, "setup-done");
  const env = NodePath.join(project, ".env");
  const link = NodePath.join(checkout, ".env");
  const marker = "a3892b1b-fa0e-4301-946c-0229d6776a11\n";
  await NodeFSP.mkdir(modules);
  await NodeFSP.writeFile(installed, "A");
  await NodeFSP.utimes(installed, 1, 1);
  await NodeFSP.mkdir(markerDir);
  await NodeFSP.writeFile(done, marker);
  await NodeFSP.writeFile(env, "project env");
  await NodeFSP.symlink(env, link);
  const pointer = await stat(NodePath.join(checkout, ".git"));
  const dev = pointer.dev + 1n;
  const stamp = (s: FileStat) => [dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mode, s.size].join("/");
  const treeFields = (s: FileStat) => [dev, s.ino, s.mode, s.uid, s.gid, s.birthtimeNs];
  const tuple = (...values: bigint[]) => "(" + values.join(", ") + ")";
  const root = await stat(modules);
  const file = await stat(installed);
  const directory = await stat(markerDir);
  const success = await stat(done);
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["", treeFields(root).join("/"), ""]))
    .update(
      JSON.stringify([
        "installed.js",
        [...treeFields(file), file.mtimeNs, file.size].join("/"),
        NodeCrypto.createHash("sha256").update("A").digest("hex"),
      ]),
    )
    .digest("hex");
  const proof = {
    root: project,
    checkout: stamp(pointer),
    head,
    marker,
    links: [{ name: ".env", stamp: stamp(await stat(link)) }],
    cacheSlots: { node_modules: 31 },
    modules: { node_modules: digest },
    posixMetadataV1: metadataDigest(
      "node_modules",
      tuple(dev, root.ino),
      await provenance(modules),
      "node_modules/installed.js",
      tuple(dev, file.ino),
      await provenance(installed),
    ),
    markerMetadataV1: metadataDigest(
      tuple(dev, directory.ino, directory.mode, directory.uid, directory.gid),
      tuple(success.mode, success.uid, success.gid),
      await provenance(markerDir),
      await provenance(done),
    ),
  };
  await NodeFSP.writeFile(NodePath.join(admin, "t3-setup-proof-v1"), JSON.stringify(proof), {
    flag: "wx",
    mode: 0o600,
  });
  return {
    identity: [dev, pointer.ino, pointer.birthtimeNs, pointer.ctimeNs].join("/"),
    installed,
  };
}
