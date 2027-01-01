// @effect-diagnostics nodeBuiltinImport:off - setup runs this before `vp i`, so only Node built-ins exist.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** `statfs` type of ext2 to ext4. They cannot clone files, so a package with one link there is a full copy. */
export const EXT_FILESYSTEM = 0xef53;

/** Where pnpm keeps what it knows about the last install in `checkout`. */
export const pnpmInstallRecord = (checkout: string) =>
  NodePath.join(checkout, "node_modules/.modules.yaml");

/** The store that the last install in `checkout` used, or undefined when none is recorded there. */
export const pnpmStoreDir = (checkout: string) => {
  const record = pnpmInstallRecord(checkout);
  if (!NodeFS.existsSync(record)) return undefined;
  const { storeDir }: { storeDir?: unknown } = JSON.parse(NodeFS.readFileSync(record, "utf8"));
  return typeof storeDir === "string" ? storeDir : undefined;
};

/** The store keeps a file under the SHA-512 of its content: `files/<2 digits>/<126 digits>[-exec]`. */
const storeFolder = /^[0-9a-f]{2}$/;
const storeFile = /^[0-9a-f]{126}(?:-exec)?$/;

/** Lets everyone list and open a folder of the store, and returns how many folders that changed. */
const shareFolder = (folder: string) => {
  const mode = NodeFS.lstatSync(folder).mode & 0o7777;
  if ((mode & 0o055) === 0o055) return 0;
  NodeFS.chmodSync(folder, mode | 0o055);
  return 1;
};

/**
 * Opens the store's private files and folders, unless the umask keeps files private too, and returns
 * how many: pnpm copies a file when its read or run permissions are not those the umask gives. A file
 * it adds takes them from the folder it creates it in: `files` for a large download, else its own.
 */
export const shareStoreFiles = async (storeDir: string, umask: number, signal: AbortSignal) => {
  // The result never depends on the umask, so setups that run at the same time agree on it.
  if ((umask & 0o055) !== 0) return 0;
  const files = NodePath.join(storeDir, "files");
  if (!NodeFS.lstatSync(files, { throwIfNoEntry: false })?.isDirectory()) return 0;
  const draft = NodePath.join(storeDir, `worktree-setup-${NodeCrypto.randomUUID()}`);
  signal.throwIfAborted();
  let shared = shareFolder(files);
  try {
    // A cancel arrives while a folder is being listed, so each listing is followed by a check.
    for (const folder of await NodeFSP.readdir(files, { withFileTypes: true })) {
      signal.throwIfAborted();
      if (!folder.isDirectory() || !storeFolder.test(folder.name)) continue;
      const directory = NodePath.join(files, folder.name);
      shared += shareFolder(directory);
      // Reading the names after that also finds a file that was added while the folder was private.
      const names = await NodeFSP.readdir(directory);
      signal.throwIfAborted();
      for (const name of names) {
        if (!storeFile.test(name)) continue;
        const file = NodePath.join(directory, name);
        const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const found = stat.mode & 0o7777;
        const mode = found | (found & 0o100 ? 0o055 : 0o044);
        if (mode === found) continue;
        const content = NodeFS.readFileSync(file);
        // pnpm repairs damaged content in place, so publishing what was read before would undo that.
        if (folder.name + name.slice(0, 126) !== NodeCrypto.hash("sha512", content)) continue;
        // An install may link to the file, and a sealed worktree's proof records the mode: give the
        // store its own file instead of changing that one.
        NodeFS.writeFileSync(draft, content, { flag: "wx" });
        NodeFS.chmodSync(draft, mode);
        NodeFS.utimesSync(draft, stat.atime, stat.mtime);
        NodeFS.renameSync(draft, file);
        shared += 1;
      }
    }
  } finally {
    NodeFS.rmSync(draft, { force: true });
  }
  return shared;
};

/** Counts the packages with a single link among up to `limit` taken evenly from an install. */
export const sampleCopiedPackages = (modules: string, limit = 200) => {
  const virtualStore = NodePath.join(modules, ".pnpm");
  const packages = NodeFS.readdirSync(virtualStore).filter((entry) => entry.includes("@"));
  const step = Math.max(1, Math.ceil(packages.length / limit));
  let sampled = 0;
  let copied = 0;
  for (let index = 0; index < packages.length; index += step) {
    const entry = packages[index]!;
    // `@scope+name@1.0.0_peer@2.0.0` holds `node_modules/@scope/name`.
    const name = entry.slice(0, entry.indexOf("@", 1)).replace("+", "/");
    const manifest = NodeFS.lstatSync(
      NodePath.join(virtualStore, entry, "node_modules", name, "package.json"),
      { throwIfNoEntry: false },
    );
    if (!manifest) continue;
    sampled += 1;
    if (manifest.nlink === 1) copied += 1;
  }
  return { sampled, copied };
};
