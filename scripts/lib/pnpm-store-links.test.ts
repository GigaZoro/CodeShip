// @effect-diagnostics nodeBuiltinImport:off -- Link counts and file modes exist only on real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { pnpmStoreDir, sampleCopiedPackages, shareStoreFiles } from "./pnpm-store-links.ts";

// Another process that changes a store file while setup works on it.
const other = vi.hoisted(() => ({
  afterStat: undefined as ((file: unknown) => void) | undefined,
  afterRead: undefined as ((file: unknown) => void) | undefined,
  afterList: undefined as ((file: unknown) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    readdir: async (...args: Array<unknown>) => {
      const names = await Reflect.apply(original.readdir, original, args);
      other.afterList?.(args[0]);
      return names;
    },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  const then =
    (name: "lstatSync" | "readFileSync" | "copyFileSync", next: "afterStat" | "afterRead") =>
    (...args: Array<unknown>) => {
      const result = Reflect.apply(original[name], original, args);
      other[next]?.(args[0]);
      return result;
    };
  return {
    ...original,
    lstatSync: then("lstatSync", "afterStat"),
    readFileSync: then("readFileSync", "afterRead"),
    copyFileSync: then("copyFileSync", "afterRead"),
  };
});
/** Runs `change` once, right after setup looked at, read or listed `file`. */
const during = (moment: keyof typeof other, file: string, change: () => void) => {
  const changed = vi.fn(change);
  other[moment] = (target) => {
    if (target !== file) return;
    other[moment] = undefined;
    changed();
  };
  onTestFinished(() => {
    other[moment] = undefined;
    expect(changed).toHaveBeenCalledOnce();
  });
};

const temporaryFolder = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pnpm-store-links-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return root;
};
/** Creates `folder` and its missing parents, open to everyone whatever umask the tests run under. */
const makeFolder = (folder: string) => {
  const first = NodeFS.mkdirSync(folder, { recursive: true });
  if (first === undefined) return;
  for (let made = folder; made.length >= first.length; made = NodePath.dirname(made))
    NodeFS.chmodSync(made, 0o755);
};
const write = (file: string, mode = 0o644, content: string | Buffer = "{}") => {
  makeFolder(NodePath.dirname(file));
  NodeFS.writeFileSync(file, content);
  NodeFS.chmodSync(file, mode);
  return file;
};
const modeOf = (file: string) => NodeFS.statSync(file).mode & 0o777;
const active = () => AbortSignal.timeout(30_000);

describe("pnpmStoreDir", () => {
  it("reads the store from the checkout's last install, and knows none without an install", () => {
    const root = temporaryFolder();
    expect(pnpmStoreDir(root)).toBeUndefined();
    const record = write(NodePath.join(root, "node_modules/.modules.yaml"));
    expect(pnpmStoreDir(root)).toBeUndefined();
    NodeFS.writeFileSync(record, JSON.stringify({ storeDir: "/stores/v11" }));
    expect(pnpmStoreDir(root)).toBe("/stores/v11");
  });
});

/** Where pnpm keeps `content`: its name is the content's SHA-512. */
const storePath = (store: string, content: string, suffix = "") => {
  const hash = NodeCrypto.hash("sha512", content);
  return NodePath.join(store, "files", hash.slice(0, 2), hash.slice(2) + suffix);
};
const storeFile = (store: string, content: string, mode: number, suffix = "") =>
  write(storePath(store, content, suffix), mode, content);

// oxlint-disable-next-line t3code/no-global-process-runtime -- Windows keeps no such modes, and setup's helpers have no Effect runtime.
describe.skipIf(process.platform === "win32")("shareStoreFiles", () => {
  it.each([
    ["002", 0o002],
    ["022", 0o022],
  ] as const)(
    "gives private files the same permissions under every umask that lets everyone read (%s)",
    async (_name, umask) => {
      const store = temporaryFolder();
      const text = storeFile(store, "text", 0o600);
      const program = storeFile(store, "program", 0o700, "-exec");
      const open = storeFile(store, "open", 0o664);
      expect(await shareStoreFiles(store, umask, active())).toBe(2);
      expect([text, program, open].map(modeOf)).toEqual([0o644, 0o755, 0o664]);
      expect([text, program, open].map((file) => NodeFS.readFileSync(file, "utf8"))).toEqual([
        "text",
        "program",
        "open",
      ]);
      expect(await shareStoreFiles(store, umask, active())).toBe(0);
    },
  );

  // pnpm gives a file it adds the permissions of the folder it creates it in, whatever the umask is.
  it("opens private folders, so that files pnpm adds later can be linked too", async () => {
    const store = temporaryFolder();
    const text = storeFile(store, "text", 0o600);
    const empty = NodePath.join(store, "files/00");
    makeFolder(empty);
    const folders = [NodePath.join(store, "files"), NodePath.dirname(text), empty];
    for (const folder of folders) NodeFS.chmodSync(folder, 0o700);
    expect(await shareStoreFiles(store, 0o022, active())).toBe(4);
    expect([...folders, text].map(modeOf)).toEqual([0o755, 0o755, 0o755, 0o644]);
    expect(await shareStoreFiles(store, 0o022, active())).toBe(0);
  });

  it.each([
    ["027", 0o027],
    ["077", 0o077],
  ] as const)(
    "changes nothing under a umask that keeps files from others (%s)",
    async (_name, umask) => {
      const store = temporaryFolder();
      const text = storeFile(store, "text", 0o600);
      const folders = [NodePath.join(store, "files"), NodePath.dirname(text)];
      for (const folder of folders) NodeFS.chmodSync(folder, 0o700);
      expect(await shareStoreFiles(store, umask, active())).toBe(0);
      expect([...folders, text].map(modeOf)).toEqual([0o700, 0o700, 0o600]);
    },
  );

  it("leaves an install that links to a file unchanged, whose setup proof records its mode", async () => {
    const store = temporaryFolder();
    const stored = storeFile(store, "linked", 0o600);
    const installed = NodePath.join(store, "installed");
    NodeFS.linkSync(stored, installed);
    NodeFS.utimesSync(stored, 1_700_000_000, 1_700_000_000);
    const before = NodeFS.statSync(installed);
    const entries = NodeFS.readdirSync(store);
    expect(await shareStoreFiles(store, 0o022, active())).toBe(1);
    const after = NodeFS.statSync(installed);
    expect([after.ino, after.mode, after.mtimeMs]).toEqual([
      before.ino,
      before.mode,
      before.mtimeMs,
    ]);
    expect(modeOf(stored)).toBe(0o644);
    // pnpm hashes a stored file again when it is newer than its last check.
    expect(NodeFS.statSync(stored).mtimeMs).toBe(before.mtimeMs);
    expect(NodeFS.readdirSync(store)).toEqual(entries);
  });

  it("leaves an install unchanged that links to a file while setup works on it", async () => {
    const store = temporaryFolder();
    const stored = storeFile(store, "text", 0o600);
    const installed = NodePath.join(store, "installed");
    during("afterStat", stored, () => NodeFS.linkSync(stored, installed));
    expect(await shareStoreFiles(store, 0o022, active())).toBe(1);
    expect([modeOf(installed), modeOf(stored)]).toEqual([0o600, 0o644]);
  });

  it("never puts damaged content back over a file that pnpm repairs at the same time", async () => {
    const store = temporaryFolder();
    const stored = storeFile(store, "text", 0o600);
    NodeFS.linkSync(stored, NodePath.join(store, "installed"));
    NodeFS.writeFileSync(stored, "damaged");
    during("afterRead", stored, () => NodeFS.writeFileSync(stored, "text"));
    const shared = await shareStoreFiles(store, 0o022, active());
    expect(NodeFS.readFileSync(stored, "utf8")).toBe("text");
    expect(shared).toBe(0);
    expect(await shareStoreFiles(store, 0o022, active())).toBe(1);
    expect([NodeFS.readFileSync(stored, "utf8"), modeOf(stored)]).toEqual(["text", 0o644]);
  });

  it("skips the temporary files pnpm writes next to the store's folders", async () => {
    const store = temporaryFolder();
    const stored = storeFile(store, "text", 0o600);
    const streamed = write(NodePath.join(store, "files/stream-1"), 0o600);
    const partial = write(NodePath.join(NodePath.dirname(stored), "partial"), 0o600);
    expect(await shareStoreFiles(store, 0o022, active())).toBe(1);
    expect([stored, streamed, partial].map(modeOf)).toEqual([0o644, 0o600, 0o600]);
  });

  it("never follows a symbolic link out of the store", async () => {
    const outside = temporaryFolder();
    const text = storeFile(outside, "text", 0o600);
    const files = NodePath.join(outside, "files");
    const shard = NodePath.dirname(text);

    const linkedFiles = temporaryFolder();
    NodeFS.symlinkSync(files, NodePath.join(linkedFiles, "files"));
    const linkedFolder = temporaryFolder();
    makeFolder(NodePath.join(linkedFolder, "files"));
    NodeFS.symlinkSync(shard, NodePath.join(linkedFolder, "files", NodePath.basename(shard)));
    const linkedFile = temporaryFolder();
    makeFolder(NodePath.dirname(storePath(linkedFile, "text")));
    NodeFS.symlinkSync(text, storePath(linkedFile, "text"));

    for (const folder of [files, shard]) NodeFS.chmodSync(folder, 0o700);
    for (const store of [linkedFiles, linkedFolder, linkedFile])
      expect(await shareStoreFiles(store, 0o022, active())).toBe(0);
    expect([files, shard, text].map(modeOf)).toEqual([0o700, 0o700, 0o600]);
  });

  it.each([
    ["before it starts", undefined, [0o700, 0o700, 0o600]],
    ["while it lists the store", "files", [0o755, 0o700, 0o600]],
    ["while it lists a folder", "shard", [0o755, 0o755, 0o600]],
  ] as const)(
    "changes nothing more once the setup is cancelled %s",
    async (_name, listed, modes) => {
      const store = temporaryFolder();
      const text = storeFile(store, "text", 0o600);
      const shard = NodePath.dirname(text);
      const files = NodePath.join(store, "files");
      for (const folder of [files, shard]) NodeFS.chmodSync(folder, 0o700);
      const cancelled = new AbortController();
      const cancel = () => cancelled.abort(new Error("Cancelled by SIGTERM."));
      if (listed) during("afterList", { files, shard }[listed], cancel);
      else cancel();
      await expect(shareStoreFiles(store, 0o022, cancelled.signal)).rejects.toThrow(
        "Cancelled by SIGTERM.",
      );
      expect([files, shard, text].map(modeOf)).toEqual(modes);
    },
  );
});

// Which permissions pnpm gives a store file, and when it links one, are pnpm's own rules, so only the
// pnpm that installs this repository can show that `shareStoreFiles` covers them all.
// oxlint-disable-next-line t3code/no-global-process-runtime -- Setup shares the store only on Linux, and this test has no Effect runtime.
describe.skipIf(process.platform !== "linux")("pnpm with a shared store", () => {
  it("links the files a private install stored and the files it adds, large ones too", async () => {
    const root = temporaryFolder();
    const archives = NodePath.join(root, "archives");
    makeFolder(archives);
    // pnpm writes a file of more than 4 MiB while it still downloads the package, in another folder.
    const contents = [
      ["text", 0o644, 16],
      ["program", 0o755, 16],
      ["large-text", 0o644, 5 * 1024 * 1024],
      ["large-program", 0o755, 5 * 1024 * 1024],
    ] as const;
    for (const name of ["stored", "added"]) {
      const source = NodePath.join(root, name);
      write(NodePath.join(source, "package/package.json"), 0o644, JSON.stringify({ name }));
      // Random content keeps the download large after its compression.
      for (const [file, mode, size] of contents)
        write(NodePath.join(source, "package", file), mode, NodeCrypto.randomBytes(size));
      NodeChildProcess.execFileSync("tar", [
        "-czf",
        NodePath.join(archives, `${name}.tgz`),
        "-C",
        source,
        "package",
      ]);
    }
    const server = NodeHttp.createServer((request, response) => {
      const archive = NodePath.join(archives, NodePath.basename(request.url ?? ""));
      if (!archive.endsWith(".tgz")) return response.writeHead(404).end();
      const body = NodeFS.readFileSync(archive);
      response.writeHead(200, { "content-length": body.length }).end(body);
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    onTestFinished(() => void server.close());
    const registry = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;

    const store = NodePath.join(root, "store");
    /** Installs `names` in a new project, and returns its package files that are copies of the store's. */
    const copiesIn = async (project: string, umask: string, names: ReadonlyArray<string>) => {
      const folder = NodePath.join(root, project);
      write(
        NodePath.join(folder, "package.json"),
        0o644,
        JSON.stringify({
          name: project,
          dependencies: Object.fromEntries(names.map((name) => [name, `${registry}${name}.tgz`])),
        }),
      );
      await NodeUtil.promisify(NodeChildProcess.execFile)(
        "sh",
        [
          "-c",
          'umask "$0" && exec pnpm install --no-frozen-lockfile --store-dir "$1" --registry "$2"',
          umask,
          store,
          registry,
        ],
        {
          cwd: folder,
          // Leaves out the machine's own pnpm settings, which can change how packages are imported.
          env: { PATH: process.env.PATH, HOME: root },
        },
      );
      return names
        .flatMap((name) =>
          ["package.json", ...contents.map(([file]) => file)].map((file) => `${name}/${file}`),
        )
        .filter((file) => {
          const installed = NodePath.join(folder, "node_modules", file);
          return NodeFS.statSync(installed).nlink === 1;
        });
    };

    expect(await copiesIn("main", "077", ["stored"])).toEqual([]);
    expect(await copiesIn("before", "022", ["stored"])).toHaveLength(contents.length + 1);
    const [version] = NodeFS.readdirSync(store);
    await shareStoreFiles(NodePath.join(store, version!), 0o022, active());
    expect(await copiesIn("after", "022", ["stored", "added"])).toEqual([]);
  });
});

describe("sampleCopiedPackages", () => {
  it("tells packages linked to the store from copies, scoped ones too", () => {
    const root = temporaryFolder();
    const modules = NodePath.join(root, "node_modules");
    const stored = write(NodePath.join(root, "store/manifest"));
    const linked = NodePath.join(modules, ".pnpm/@scope+linked@1.0.0/node_modules/@scope/linked");
    NodeFS.mkdirSync(linked, { recursive: true });
    NodeFS.linkSync(stored, NodePath.join(linked, "package.json"));
    write(NodePath.join(modules, ".pnpm/copied@1.0.0_peer@2.0.0/node_modules/copied/package.json"));
    write(NodePath.join(modules, ".pnpm/lock.yaml"));
    NodeFS.mkdirSync(NodePath.join(modules, ".pnpm/node_modules"));
    expect(sampleCopiedPackages(modules)).toEqual({ sampled: 2, copied: 1 });
  });

  it("samples a large install evenly within its limit", () => {
    const modules = NodePath.join(temporaryFolder(), "node_modules");
    for (let index = 10; index < 35; index += 1)
      write(
        NodePath.join(modules, `.pnpm/pkg${index}@1.0.0/node_modules/pkg${index}/package.json`),
      );
    expect(sampleCopiedPackages(modules, 10)).toEqual({ sampled: 9, copied: 9 });
  });
});
