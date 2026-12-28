// @effect-diagnostics nodeBuiltinImport:off -- The setup proof runs without workspace dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import * as setup from "./worktree-setup-proof.ts";
import { inspectPosixMetadata, TrackedMetadataRefusal } from "./posix-worktree-metadata.ts";

it.skipIf(isWindowsHost)(
  "binds independent file backups to their original provenance",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "backup-provenance-"));
    try {
      const saved = NodePath.join(root, "saved");
      await NodeFSP.mkdir(saved);
      const name = "package";
      await NodeFSP.writeFile(NodePath.join(root, name), "data");
      const signal = AbortSignal.timeout(10_000);
      const stamp = await inspectPosixMetadata(root, { files: [name], copyTo: saved }, signal);
      expect(stamp).toBeDefined();
      const inspect = (cwd: string, expected: string) =>
        inspectPosixMetadata(
          cwd,
          { files: [name], provenance: new Map([[name, expected]]) },
          signal,
        );
      expect(await inspect(root, stamp!)).toBeDefined();
      expect(await inspect(saved, stamp!)).toBeDefined();
      await expect(inspect(saved, "0".repeat(64))).rejects.toMatchObject({
        safeReason: "file provenance changed",
        entryPath: name,
      });
      if (isDarwinHost) {
        await NodeUtil.promisify(NodeChildProcess.execFile)("/usr/bin/xattr", [
          "-w",
          "user.codeship",
          "different",
          NodePath.join(saved, name),
        ]);
        await expect(inspect(saved, stamp!)).rejects.toMatchObject({
          safeReason: "extended attributes",
          clearing: "extended attributes",
          entryPath: name,
        });
      }
    } finally {
      await NodeFSP.rm(root, { force: true, recursive: true });
    }
  },
);

it.skipIf(isWindowsHost)(
  "inspects tracked parent directories and symlinks without following their targets",
  async () => {
    const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tracked-metadata-"));
    try {
      const root = NodePath.join(temp, "checkout");
      const parent = NodePath.join(root, "nested");
      const link = NodePath.join(parent, "link");
      const target = NodePath.join(temp, "external");
      await NodeFSP.mkdir(parent, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, ".git"), "pointer");
      await NodeFSP.writeFile(target, "owner");
      await NodeFSP.symlink(target, link);
      const inspect = (name = "nested/link", mode = "120000") =>
        inspectPosixMetadata(
          root,
          { tracked: `H ${mode} ${"1".repeat(40)} 0\t${name}\0` },
          AbortSignal.timeout(10_000),
        );
      const setAttribute = (path: string) => {
        const run = NodeUtil.promisify(NodeChildProcess.execFile);
        return isDarwinHost
          ? run("/usr/bin/xattr", ["-sw", "user.codeship", "owner", path])
          : run("/usr/bin/python3", [
              "-I",
              "-c",
              "import os, sys; os.setxattr(sys.argv[1], 'user.codeship', b'owner', follow_symlinks=False)",
              path,
            ]);
      };
      await setAttribute(target);
      expect(await inspect()).toBeDefined();
      await NodeFSP.unlink(target);
      expect(await inspect()).toBeDefined();
      if (isDarwinHost) {
        await setAttribute(link);
        await expect(inspect()).rejects.toThrow(/extended attributes.*"nested\/link"/);
        await NodeFSP.unlink(link);
        await NodeFSP.symlink(target, link);
      }
      const name = "nested/source\nfile";
      const file = NodePath.join(root, name);
      await NodeFSP.writeFile(file, "data");
      await NodeFSP.link(file, target);
      await expect(inspect(name, "100644")).rejects.toThrow(
        'unverified hard links at "nested/source\\nfile"',
      );
      await NodeFSP.unlink(target);
      await NodeFSP.chmod(file, 0);
      await expect(inspect(name, "100644")).rejects.toThrow(
        /(?:permissions|EACCES).*"nested\/source\\nfile"/,
      );
      await NodeFSP.unlink(file);
      await expect(inspect(name, "100644")).rejects.toThrow(/ENOENT.*"nested\/source\\nfile"/);
      await setAttribute(parent);
      await expect(inspect()).rejects.toThrow(/extended attributes.*"nested"/);
    } finally {
      await NodeFSP.rm(temp, { recursive: true, force: true });
    }
  },
);

const run = NodeUtil.promisify(NodeChildProcess.execFile);

// A checkout under umask 0022 whose tracked files are `names`, all regular and plain.
async function trackedCheckout(names: readonly string[], folder = "checkout") {
  const temp = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tracked-refusal-")),
  );
  onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
  const root = NodePath.join(temp, folder);
  await NodeFSP.mkdir(root);
  await NodeFSP.chmod(root, 0o755);
  await NodeFSP.writeFile(NodePath.join(root, ".git"), "pointer");
  for (const name of names) {
    const file = NodePath.join(root, name);
    for (let dir = NodePath.dirname(name); dir !== "."; dir = NodePath.dirname(dir)) {
      await NodeFSP.mkdir(NodePath.join(root, dir), { recursive: true });
      await NodeFSP.chmod(NodePath.join(root, dir), 0o755);
    }
    await NodeFSP.writeFile(file, "data");
    await NodeFSP.chmod(file, 0o644);
  }
  const tracked = [...names]
    .sort()
    .map((name) => `H 100644 ${"1".repeat(40)} 0\t${name}\0`)
    .join("");
  return {
    root,
    temp,
    inspect: (backups?: string) =>
      inspectPosixMetadata(
        root,
        { tracked, serverUmask: 0o022, backups },
        AbortSignal.timeout(30_000),
      ),
  };
}

const camSource = "modules/cam/src/index.ts";
const camAlias =
  "node_modules/.pnpm/@acme+cam@file+modules+cam/node_modules/@acme/cam/src/index.ts";

// Hard-links the checkout's tracked `source` to `name` below `directory`.
async function linkSource(
  checkout: Awaited<ReturnType<typeof trackedCheckout>>,
  directory: string,
  name = camAlias,
  source = camSource,
) {
  const alias = NodePath.join(directory, name);
  await NodeFSP.mkdir(NodePath.dirname(alias), { recursive: true });
  await NodeFSP.link(NodePath.join(checkout.root, source), alias);
}

it.skipIf(isWindowsHost)(
  "accepts a tracked file whose only other name is its pnpm file: alias in the checkout",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    await linkSource(checkout, checkout.root);

    const evidence = checkout.inspect();

    await expect(evidence).resolves.toMatch(/^[a-f0-9]{64}$/);
  },
);

it.skipIf(isWindowsHost)(
  "accepts the pnpm file: alias copies that release backups and a requeued release's backup hard-linked",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    await linkSource(checkout, checkout.root);
    const backups = NodePath.join(checkout.temp, "worktree-releases");
    for (const saved of ["saved-first", "saved-requeued"])
      await linkSource(checkout, NodePath.join(backups, saved));

    const evidence = checkout.inspect(backups);

    await expect(evidence).resolves.toMatch(/^[a-f0-9]{64}$/);
  },
);

const camLinkFix =
  'unverified hard links at "modules/cam/src/index.ts". Its other name is "node_modules/.pnpm/@acme+cam@file+modules+cam/node_modules/@acme/cam/src/index.ts": pnpm linked the package folder "modules/cam" into node_modules. Replace each tracked file in that folder with its own copy (cp -p it to a new name, then move the copy over it). That changes the setup output, so release with --save-ignored.';

it.skipIf(isWindowsHost)(
  "names the pnpm package folder when a tracked file it linked also has a name outside the checkout",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    await linkSource(checkout, checkout.root);
    await linkSource(checkout, checkout.temp, "elsewhere.ts");

    const refusal = checkout.inspect();

    await expect(refusal).rejects.toStrictEqual(new TrackedMetadataRefusal(camLinkFix));
  },
);

it.skipIf(isWindowsHost)(
  "counts the pnpm file: alias once when the backups folder holds the checkout itself",
  async () => {
    const checkout = await trackedCheckout([camSource], "saved-checkout");
    await linkSource(checkout, checkout.root);
    await linkSource(checkout, checkout.temp, "elsewhere.ts");

    const refusal = checkout.inspect(checkout.temp);

    await expect(refusal).rejects.toStrictEqual(new TrackedMetadataRefusal(camLinkFix));
  },
);

it.skipIf(isWindowsHost)(
  "holds a backup name that is not a saved copy of the pnpm file: alias",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    await linkSource(checkout, checkout.root);
    const backups = NodePath.join(checkout.temp, "worktree-releases");
    await linkSource(checkout, NodePath.join(backups, "saved-first"), "renamed.ts");

    const refusal = checkout.inspect(backups);

    await expect(refusal).rejects.toStrictEqual(new TrackedMetadataRefusal(camLinkFix));
  },
);

it.skipIf(isWindowsHost)(
  "holds a backup copy that a release backup reaches only through a symlink",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    await linkSource(checkout, checkout.root);
    const backups = NodePath.join(checkout.temp, "worktree-releases");
    const elsewhere = NodePath.join(checkout.temp, "elsewhere");
    await linkSource(checkout, elsewhere);
    await NodeFSP.mkdir(backups);
    await NodeFSP.symlink(elsewhere, NodePath.join(backups, "saved-first"));

    const refusal = checkout.inspect(backups);

    await expect(refusal).rejects.toStrictEqual(new TrackedMetadataRefusal(camLinkFix));
  },
);

const genericLinkFix =
  "Another name links to the same data: replace it with its own copy (cp -p it to a new name, then move the copy over it). If find -samefile shows that name is an ignored file in the checkout, release with --save-ignored.";

it.skipIf(isWindowsHost)(
  "holds a pnpm file: alias that the checkout reaches only through a symlinked node_modules",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    const outside = NodePath.join(checkout.temp, "outside-modules");
    await linkSource(checkout, outside, camAlias.slice("node_modules/".length));
    await NodeFSP.symlink(outside, NodePath.join(checkout.root, "node_modules"));

    const refusal = checkout.inspect();

    await expect(refusal).rejects.toStrictEqual(
      new TrackedMetadataRefusal(`unverified hard links at "${camSource}". ${genericLinkFix}`),
    );
  },
);

it.skipIf(isWindowsHost)(
  "does not count a tracked file inside a pnpm file: package folder as its own alias",
  async () => {
    const checkout = await trackedCheckout([camAlias]);
    await linkSource(checkout, checkout.temp, "elsewhere.ts", camAlias);

    const refusal = checkout.inspect();

    await expect(refusal).rejects.toStrictEqual(
      new TrackedMetadataRefusal(`unverified hard links at "${camAlias}". ${genericLinkFix}`),
    );
  },
);

it.skipIf(isWindowsHost)(
  "gives the generic fix for a hard link that no pnpm file: dependency made",
  async () => {
    const checkout = await trackedCheckout([camSource]);
    await linkSource(
      checkout,
      checkout.root,
      "node_modules/.pnpm/cam@1.0.0/node_modules/cam/src/index.ts",
    );

    const refusal = checkout.inspect();

    await expect(refusal).rejects.toStrictEqual(
      new TrackedMetadataRefusal(`unverified hard links at "${camSource}". ${genericLinkFix}`),
    );
  },
);

it.skipIf(isWindowsHost)(
  "gives the generic fix when a linked package folder is too long to name in full",
  async () => {
    const folder = Array.from({ length: 4 }, (_, i) => String(i).repeat(100)).join("/");
    const source = `${folder}/index.ts`;
    const checkout = await trackedCheckout([source]);
    await linkSource(
      checkout,
      checkout.root,
      "node_modules/.pnpm/cam@file+long/node_modules/cam/index.ts",
      source,
    );
    await linkSource(checkout, checkout.temp, "elsewhere.ts", source);

    const display = JSON.stringify(source);
    const shortened = `${display.slice(0, 140)}...${display.slice(-217)}`;

    const refusal = checkout.inspect();

    await expect(refusal).rejects.toStrictEqual(
      new TrackedMetadataRefusal(`unverified hard links at ${shortened}. ${genericLinkFix}`),
    );
  },
);

it.skipIf(isWindowsHost)("names the modes Git creates under the server's umask", async () => {
  const checkout = await trackedCheckout(["a.txt"]);
  await NodeFSP.chmod(NodePath.join(checkout.root, "a.txt"), 0o666);

  const refusal = checkout.inspect();

  await expect(refusal).rejects.toStrictEqual(
    new TrackedMetadataRefusal(
      'nonstandard permissions at "a.txt". Under umask 0022, Git creates tracked files as 0644 (0755 when executable) and folders as 0755: set those permissions with chmod.',
    ),
  );
});

// On macOS a tracked file has the group of the folder that holds the checkout.
it
  .runIf(isDarwinHost && process.geteuid?.() !== 0 && new Set(process.getgroups?.()).size > 1)
  .each([
    {
      group: "that its account is in",
      isMember: true,
      remedy: (owner: string) => `Change its owner and group to ${owner} with chown -h.`,
      follow: (file: string, owner: string) => run("/usr/sbin/chown", ["-h", owner, file]),
    },
    {
      group: "that its account is not in",
      isMember: false,
      remedy: (owner: string) =>
        `Its owner and group must be ${owner}, and only root can give it that group. A new copy gets it from its folder: cp -R it to a new name beside it, delete the original, then rename the copy.`,
      follow: async (file: string) => {
        const copy = `${file}-copy`;
        await run("/bin/cp", ["-R", file, copy]);
        await NodeFSP.rm(file, { recursive: true });
        await NodeFSP.rename(copy, file);
      },
    },
  ])(
  "accepts a tracked folder that needs a group $group once its advice is followed",
  async ({ isMember, remedy, follow }) => {
    const { temp, root, inspect } = await trackedCheckout(["folder/a.txt"]);
    const { uid, gid } = await NodeFSP.stat(root);
    const needed = process.getgroups!().find((group) => group !== gid)!;
    for (const folder of [temp, root]) await NodeFSP.chown(folder, uid, needed);
    const groups = vi.spyOn(process, "getgroups").mockReturnValue(isMember ? [gid, needed] : [gid]);
    onTestFinished(() => groups.mockRestore());
    const owner = `${uid}:${needed}`;

    await expect(inspect()).rejects.toStrictEqual(
      new TrackedMetadataRefusal(`unexpected owner or group at "folder". ${remedy(owner)}`),
    );

    await follow(NodePath.join(root, "folder"), owner);
    if (isMember) await follow(NodePath.join(root, "folder/a.txt"), owner);
    await expect(inspect()).resolves.toMatch(/^[a-f0-9]{64}$/);
  },
);

it.skipIf(isWindowsHost)("keeps a refusal without a known fix a plain error", async () => {
  const checkout = await trackedCheckout(["a.txt"]);
  await NodeFSP.unlink(NodePath.join(checkout.root, "a.txt"));

  const refusal = await checkout.inspect().catch((error: unknown) => error);

  expect(refusal).not.toBeInstanceOf(TrackedMetadataRefusal);
  expect(refusal).toEqual(new Error('ENOENT: No such file or directory at "a.txt"'));
});

it("reports a whole added cache subtree and rejects simultaneous edits to installed files", async () => {
  const cwd = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "setup-proof-"));
  try {
    const installed = NodePath.join(cwd, "node_modules", "installed.js");
    const marker = "3fde450a-8182-405c-aab1-551634a00012\n";
    const signal = new AbortController().signal;
    await NodeFSP.mkdir(NodePath.dirname(installed));
    const gitFile = NodePath.join(cwd, ".git");
    await NodeFSP.writeFile(gitFile, "gitdir: admin");
    await NodeFSP.writeFile(installed, "setup");
    // Use whole seconds so restoring mtime does not lose filesystem precision.
    await NodeFSP.utimes(installed, 1, 1);
    await NodeFSP.mkdir(NodePath.join(cwd, ".t3"));
    await NodeFSP.writeFile(NodePath.join(cwd, ".t3", "setup-done"), marker);
    const existingCache = NodePath.join(cwd, "node_modules", ".cache");
    await NodeFSP.mkdir(existingCache);
    await NodeFSP.writeFile(NodePath.join(existingCache, "installed.txt"), "from setup");
    const proof = {
      root: cwd,
      checkout: setup.setupFileStamp(await NodeFSP.lstat(gitFile, { bigint: true })),
      head: "a".repeat(40),
      links: [],
      marker,
      ...(await setup.sealSetupTrees(cwd, ["node_modules"], signal)),
      markerMetadataV1: await setup.sealSetupMarkers(cwd, "setup-done", signal),
    };
    const status = "!! .t3/\0!! node_modules/";
    const inspect = () => setup.inspectSetupProof(proof, cwd, status, signal);

    const alias = NodePath.join(cwd, "store-alias");
    await NodeFSP.link(installed, alias);
    expect(await inspect()).toEqual([]);
    await NodeFSP.unlink(alias);
    expect(await inspect()).toEqual([]);

    const cache = NodePath.join(cwd, "node_modules", ".vite-temp");
    await NodeFSP.mkdir(cache);
    await NodeFSP.writeFile(NodePath.join(cache, "personal.txt"), "keep this");
    expect(await inspect()).toEqual(["node_modules/.vite-temp"]);
    // Read a saved four-slot proof as the release service would after an upgrade.
    const admin = NodePath.join(cwd, "admin");
    await NodeFSP.mkdir(admin);
    await setup.writeSetupProof(admin, NodePath.join(admin, "pending"), {
      ...proof,
      cacheSlots: { node_modules: proof.cacheSlots.node_modules! & 15 },
    });
    const oldProof = await setup.readSetupProof(admin, cwd, cwd);
    if (!oldProof) throw new Error("Expected the saved four-slot setup proof");
    expect(await setup.inspectSetupProof(oldProof, cwd, status, signal)).toEqual([
      "node_modules/.vite-temp",
    ]);
    const astro = NodePath.join(cwd, "node_modules", ".astro");
    await NodeFSP.mkdir(astro);
    expect(await inspect()).toEqual(["node_modules/.astro", "node_modules/.vite-temp"]);
    expect(await setup.inspectSetupProof(oldProof, cwd, status, signal)).toBeNull();
    const installedCache = {
      ...proof,
      ...(await setup.sealSetupTrees(cwd, ["node_modules"], signal)),
    };
    expect(await setup.inspectSetupProof(installedCache, cwd, status, signal)).toEqual([]);
    await NodeFSP.writeFile(NodePath.join(astro, "data-store.json"), "{}");
    expect(await setup.inspectSetupProof(installedCache, cwd, status, signal)).toBeNull();
    expect(await inspect()).toEqual(["node_modules/.astro", "node_modules/.vite-temp"]);
    expect(await setup.matchesSetupProof(proof, cwd, status, signal)).toBe(false);
    const original = await NodeFSP.stat(installed);
    await NodeFSP.writeFile(installed, "edits");
    await NodeFSP.utimes(installed, original.atime, original.mtime);
    expect(await inspect()).toBeNull();
  } finally {
    await NodeFSP.rm(cwd, { recursive: true, force: true });
  }
});

it("accepts absent module roots only for release and keeps setup reuse strict", async () => {
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "idle-setup-"));
  try {
    const root = await NodeFSP.realpath(temp);
    const signal = AbortSignal.timeout(30_000);
    const names = ["node_modules", "nested/node_modules"] as const;
    const top = NodePath.join(root, names[0]);
    const nested = NodePath.join(root, names[1]);
    const marker = "3fde450a-8182-405c-aab1-551634a00012\n";
    await NodeFSP.mkdir(NodePath.join(root, ".t3"));
    await NodeFSP.writeFile(NodePath.join(root, ".t3/setup-done"), marker);
    for (const dir of [top, nested]) {
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dir, "installed"), "package");
    }
    const proof = {
      root,
      checkout: "v2/2/3/4/5/6",
      head: "a".repeat(40),
      links: [],
      marker,
      ...(await setup.sealSetupTrees(root, names, signal)),
      markerMetadataV1: await setup.sealSetupMarkers(root, "setup-done", signal),
    };
    const status = "!! .t3/\0";
    const inspect = (purpose?: "release") =>
      setup.inspectSetupProof(proof, root, status, signal, purpose).catch(setup.missingSetupPath);
    await NodeFSP.rm(top, { recursive: true });
    expect(await inspect("release")).toBeNull();
    await NodeFSP.rm(nested, { recursive: true });
    expect(await inspect("release")).toBe("absent");
    expect(await inspect()).toBeUndefined();
    expect(
      await setup.matchesSetupFiles(proof, root, signal).catch(setup.missingSetupPath),
    ).toBeUndefined();
    await NodeFSP.symlink(NodePath.join(root, "missing"), top, "junction");
    expect(await inspect("release")).toBeNull();
    await NodeFSP.unlink(top);
    await NodeFSP.rename(NodePath.join(root, "nested"), NodePath.join(root, "outside"));
    await NodeFSP.symlink(
      NodePath.join(root, "outside"),
      NodePath.join(root, "nested"),
      "junction",
    );
    expect(await inspect("release")).toBeNull();
  } finally {
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
});

it.skipIf(isWindowsHost)(
  "requires current POSIX metadata evidence for installed files and setup markers",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "setup-metadata-"));
    const signal = AbortSignal.timeout(30_000);
    try {
      const modules = NodePath.join(root, "node_modules");
      const installed = NodePath.join(modules, "installed.js");
      const markerDir = NodePath.join(root, ".t3");
      const done = NodePath.join(markerDir, "setup-done");
      const running = NodePath.join(markerDir, "setup-running");
      await NodeFSP.mkdir(modules);
      await NodeFSP.writeFile(installed, "installed");
      await NodeFSP.mkdir(markerDir);
      await NodeFSP.writeFile(running, "fixture");
      const proof = {
        root,
        checkout: "v2/2/3/4/5/6",
        head: "a".repeat(40),
        links: [],
        marker: "3fde450a-8182-405c-aab1-551634a00012\n",
        ...(await setup.sealSetupTrees(root, ["node_modules"], signal)),
        markerMetadataV1: await setup.sealSetupMarkers(root, "setup-running", signal),
      };
      await NodeFSP.writeFile(done, proof.marker);
      await NodeFSP.unlink(running);
      const status = "!! .t3/\0!! node_modules/";
      const inspect = () => setup.inspectSetupProof(proof, root, status, signal);
      expect(await inspect()).toEqual([]);
      expect(
        await setup.inspectSetupProof(
          { ...proof, posixMetadataV1: undefined },
          root,
          status,
          signal,
        ),
      ).toBeNull();

      const run = NodeUtil.promisify(NodeChildProcess.execFile);
      for (const target of [installed, modules, markerDir, done]) {
        const name = "user.codeship_test";
        if (isDarwinHost) {
          await run("/usr/bin/xattr", ["-w", name, "fixture", target]);
          expect(await inspect()).toBeNull();
          expect((await run("/usr/bin/xattr", ["-p", name, target])).stdout.trim()).toBe("fixture");
          await run("/usr/bin/xattr", ["-d", name, target]);
        } else {
          await run("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; os.setxattr(sys.argv[1], sys.argv[2], b'fixture')",
            target,
            name,
          ]);
          expect(await inspect()).toBeNull();
          await run("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; assert os.getxattr(sys.argv[1], sys.argv[2]) == b'fixture'; os.removexattr(sys.argv[1], sys.argv[2])",
            target,
            name,
          ]);
        }
      }
      expect(await inspect()).toEqual([]);
      if (isDarwinHost) {
        // The task runner can substitute a portable chmod that lacks Darwin ACL operations.
        const nativeTool = (executable: string, args: string[]) =>
          run("/usr/bin/python3", [
            "-I",
            "-c",
            "import os, sys; os.execv(sys.argv[1], sys.argv[1:])",
            executable,
            ...args,
          ]);
        const acl = "everyone allow readattr";
        await nativeTool("/bin/chmod", ["+a", acl, installed]);
        expect((await nativeTool("/bin/ls", ["-le", installed])).stdout).toContain(acl);
        expect(await inspect()).toBeNull();
        await nativeTool("/bin/chmod", ["-a", acl, installed]);
        expect((await nativeTool("/bin/ls", ["-le", installed])).stdout).not.toContain(acl);
        expect(await inspect()).toEqual([]);
        await nativeTool("/usr/bin/chflags", ["hidden", modules]);
        expect(await inspect()).toBeNull();
        await nativeTool("/usr/bin/chflags", ["nohidden", modules]);
        const fork = installed + "/..namedfork/rsrc";
        await NodeFSP.writeFile(fork, "fixture");
        expect(await inspect()).toBeNull();
        expect(await NodeFSP.readFile(fork, "utf8")).toBe("fixture");
      }
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(isWindowsHost)("keeps an idle install whose link escapes its checkout", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "idle-link-"));
  onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  await NodeFSP.mkdir(NodePath.join(root, "node_modules"));
  await NodeFSP.symlink("../../outside", NodePath.join(root, "node_modules/link"));
  const signal = AbortSignal.timeout(30_000);
  const proof = {
    root,
    checkout: "v2/2/3/4/5/6",
    head: "a".repeat(40),
    marker: "3fde450a-8182-405c-aab1-551634a00013\n",
    links: [],
    ...(await setup.sealSetupTrees(root, ["node_modules"], signal)),
  };
  expect(await setup.inspectInstallCopy(root, proof, signal, true)).toBeNull();
});

it.runIf(isWindowsHost)("releases the files it reads before it reports a timeout", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "seal-timeout-"));
  onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const modules = NodePath.join(root, "node_modules");
  await NodeFSP.mkdir(modules);
  // Hashing these takes longer than the limit, so the scan is stopped while it holds one open.
  for (const name of ["first.bin", "second.bin", "third.bin"]) {
    await NodeFSP.writeFile(NodePath.join(modules, name), "");
    await NodeFSP.truncate(NodePath.join(modules, name), 500 * 1024 ** 2);
  }
  const terminate = NodeWorkerThreads.Worker.prototype.terminate;
  const stopAsked = Promise.withResolvers<void>();
  const letItStop = Promise.withResolvers<void>();
  const heldStop = vi
    .spyOn(NodeWorkerThreads.Worker.prototype, "terminate")
    .mockImplementation(async function (this: NodeWorkerThreads.Worker) {
      stopAsked.resolve();
      await letItStop.promise;
      return terminate.call(this);
    });
  onTestFinished(() => heldStop.mockRestore());
  let reported = false;
  const sealing = setup
    .sealSetupTrees(root, ["node_modules"], AbortSignal.timeout(200))
    .catch((error: unknown) => {
      reported = true;
      return error;
    });

  await stopAsked.promise;
  // Real I/O lets a report that did not wait for the worker arrive first.
  await NodeFSP.stat(modules);
  expect(reported).toBe(false);

  letItStop.resolve();
  expect(await sealing).toMatchObject({ name: "TimeoutError" });
  await NodeFSP.rename(modules, NodePath.join(root, "published"));
});
