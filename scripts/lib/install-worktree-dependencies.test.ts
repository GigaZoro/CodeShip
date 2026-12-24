// @effect-diagnostics nodeBuiltinImport:off -- Setup runs without workspace dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { expect, it, onTestFinished } from "vite-plus/test";
import * as dependencies from "./install-worktree-dependencies.ts";
import * as setup from "./worktree-setup-proof.ts";

it.skipIf(isWindowsHost)(
  "reclaims a sealed idle install without touching dirty sources and wakes it twice offline",
  async () => {
    const { idleInstallBytes, releaseIdleInstall, restoreIdleInstall, setupCheckout } =
      dependencies;
    const temp = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "idle-install-")),
    );
    onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
    const project = NodePath.join(temp, "project");
    const cwd = NodePath.join(temp, "dirty");
    await NodeFSP.mkdir(project);
    const git = (...args: string[]) =>
      NodeUtil.promisify(NodeChildProcess.execFile)(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.org",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: project, maxBuffer: 8 * 1024 * 1024 },
      );
    await git("init", "-q");
    for (const [name, body] of Object.entries({
      ".gitignore": "node_modules/\n.t3/\n",
      "package.json": "{}",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      source: "clean",
    })) {
      await NodeFSP.writeFile(NodePath.join(project, name), body);
    }
    await git("add", ".");
    await git("commit", "-qm", "fixture");
    await git("worktree", "add", "-q", "--detach", cwd, "HEAD");
    const { admin, head } = (await setupCheckout(cwd, project))!;
    const marker = "3fde450a-8182-405c-aab1-551634a00013\n";
    await NodeFSP.mkdir(NodePath.join(cwd, ".t3"));
    await NodeFSP.writeFile(NodePath.join(cwd, ".t3/setup-done"), marker);
    const modules = NodePath.join(cwd, "node_modules");
    const tool = NodePath.join(modules, "tool");
    const link = NodePath.join(modules, "link");
    const manifest = NodePath.join(cwd, "package.json");
    const lockfile = NodePath.join(cwd, "pnpm-lock.yaml");
    const source = NodePath.join(cwd, "source");
    await NodeFSP.mkdir(modules);
    await NodeFSP.writeFile(tool, "body".repeat(32768), { mode: 0o755 });
    await NodeFSP.symlink("tool", link);
    const signal = AbortSignal.timeout(30000);
    await setup.writeSetupProof(admin, NodePath.join(admin, "temporary"), {
      root: project,
      head,
      marker,
      links: [],
      checkout: setup.setupFileStamp(
        await NodeFSP.lstat(NodePath.join(cwd, ".git"), { bigint: true }),
      ),
      ...(await setup.sealSetupTrees(cwd, ["node_modules"], signal)),
      markerMetadataV1: await setup.sealSetupMarkers(cwd, "setup-done", signal),
    });
    await NodeFSP.writeFile(source, "unsaved");
    const release = () => releaseIdleInstall(project, cwd, async () => true);
    expect(await idleInstallBytes(project, cwd)).toBeNull();
    const oldStage = NodePath.join(cwd, ".t3/setup-stage");
    await NodeFSP.mkdir(oldStage);
    expect(await release()).toBe(false);
    await NodeFSP.rmdir(oldStage);
    expect(
      await releaseIdleInstall(project, cwd, async () => {
        await expect(idleInstallBytes(project, cwd)).rejects.toThrow(/busy/);
        return false;
      }),
    ).toBe(false);
    let visits = 0;
    expect(
      await releaseIdleInstall(project, cwd, async () => {
        if (++visits === 2)
          await NodeFSP.unlink(NodePath.join(admin, "t3-idle-install-v1/receipt.json"));
        return true;
      }),
    ).toBe(false);
    expect(await NodeFSP.readFile(tool, "utf8")).toBe("body".repeat(32768));
    for (let i = 0; i < 2; i++) {
      expect(await release()).toBe(true);
      expect(await idleInstallBytes(project, cwd)).toBeGreaterThan(0);
      await expect(NodeFSP.lstat(modules)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await NodeFSP.readFile(source, "utf8")).toBe("unsaved");
      expect(await restoreIdleInstall(project, cwd)).toBe(true);
      expect(await NodeFSP.readlink(link)).toBe("tool");
      expect((await NodeFSP.stat(tool)).mode & 0o111).toBeGreaterThan(0);
      expect(await NodeFSP.readFile(tool, "utf8")).toBe("body".repeat(32768));
    }
    await NodeFSP.appendFile(manifest, " ");
    expect(await release()).toBe(false);
    await NodeFSP.writeFile(manifest, "{}");
    await NodeFSP.unlink(lockfile);
    expect(await release()).toBe(false);
    await NodeFSP.writeFile(lockfile, "lockfileVersion: '9.0'\n");
    const alias = NodePath.join(cwd, "alias");
    await NodeFSP.link(tool, alias);
    expect(await release()).toBe(false);
    await NodeFSP.unlink(alias);
    await NodeFSP.appendFile(tool, "customized");
    expect(await release()).toBe(false);
    expect((await NodeFSP.readFile(tool, "utf8")).endsWith("customized")).toBe(true);
  },
);

// A checkout whose sealed setup installed two dependency folders.
const twoRootInstall = async () => {
  const temp = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "idle-install-roots-")),
  );
  onTestFinished(() => NodeFSP.rm(temp, { recursive: true, force: true }));
  const project = NodePath.join(temp, "project");
  const cwd = NodePath.join(temp, "checkout");
  await NodeFSP.mkdir(project);
  const git = (...args: string[]) =>
    NodeUtil.promisify(NodeChildProcess.execFile)(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: project, maxBuffer: 8 * 1024 * 1024 },
    );
  await git("init", "-q");
  for (const [name, body] of Object.entries({
    ".gitignore": "node_modules/\napps/web/node_modules/\n.t3/\n",
    "package.json": "{}",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
    "apps/web/package.json": "{}",
  })) {
    const target = NodePath.join(project, name);
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, body);
  }
  await git("add", ".");
  await git("commit", "-qm", "fixture");
  await git("worktree", "add", "-q", "--detach", cwd, "HEAD");
  const { admin, head } = (await dependencies.setupCheckout(cwd, project))!;
  const marker = "3fde450a-8182-405c-aab1-551634a00014\n";
  await NodeFSP.mkdir(NodePath.join(cwd, ".t3"));
  await NodeFSP.writeFile(NodePath.join(cwd, ".t3/setup-done"), marker);
  const rootModules = NodePath.join(cwd, "node_modules");
  const webModules = NodePath.join(cwd, "apps/web/node_modules");
  const reinstall = async (beforeSeal?: () => Promise<unknown>) => {
    await NodeFSP.mkdir(rootModules, { recursive: true });
    await NodeFSP.mkdir(webModules, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(rootModules, "pkg.js"), "root-dep".repeat(16_384));
    await NodeFSP.writeFile(NodePath.join(webModules, "web.js"), "web-dep".repeat(16_384));
    await beforeSeal?.();
    const signal = AbortSignal.timeout(30_000);
    await NodeFSP.rm(NodePath.join(admin, setup.setupProofName), { force: true });
    await setup.writeSetupProof(admin, NodePath.join(admin, "temporary"), {
      root: project,
      head,
      marker,
      links: [],
      checkout: setup.setupFileStamp(
        await NodeFSP.lstat(NodePath.join(cwd, ".git"), { bigint: true }),
      ),
      ...(await setup.sealSetupTrees(cwd, ["node_modules", "apps/web/node_modules"], signal)),
      markerMetadataV1: await setup.sealSetupMarkers(cwd, "setup-done", signal),
    });
  };
  await reinstall();
  // Upstream changed the dependencies and dropped a package.
  await git("rm", "-q", "apps/web/package.json");
  await NodeFSP.appendFile(NodePath.join(project, "pnpm-lock.yaml"), "# new\n");
  await git("commit", "-qam", "upstream");
  const upstream = (await git("rev-parse", "HEAD")).stdout.trim();
  const idleEntries = async () =>
    (await NodeFSP.readdir(admin)).filter((name) => name.startsWith("t3-idle-")).sort();
  return {
    ...dependencies,
    project,
    cwd,
    admin,
    rootModules,
    webModules,
    reinstall,
    idleEntries,
    /** Keeps what is archived now. The result takes the checkout back to it, without its installs. */
    saveIdleEntries: async () => {
      const saved = NodePath.join(temp, "saved");
      const entries = await idleEntries();
      const copy = (from: string, to: string) =>
        Promise.all(
          entries.map((name) =>
            NodeFSP.cp(NodePath.join(from, name), NodePath.join(to, name), { recursive: true }),
          ),
        );
      await copy(admin, saved);
      return async () => {
        for (const installed of [rootModules, webModules])
          await NodeFSP.rm(installed, { recursive: true, force: true });
        for (const name of await idleEntries())
          await NodeFSP.rm(NodePath.join(admin, name), { recursive: true });
        await copy(saved, admin);
      };
    },
    pull: () => git("-C", cwd, "checkout", "-q", "--detach", upstream),
    undoPull: () => git("-C", cwd, "checkout", "-qf", "--detach", head),
    expectInstalled: async () => {
      expect(await NodeFSP.readdir(rootModules)).toEqual(["pkg.js"]);
      expect(await NodeFSP.readdir(webModules)).toEqual(["web.js"]);
      expect(await NodeFSP.readFile(NodePath.join(rootModules, "pkg.js"), "utf8")).toBe(
        "root-dep".repeat(16_384),
      );
      expect(await NodeFSP.readFile(NodePath.join(webModules, "web.js"), "utf8")).toBe(
        "web-dep".repeat(16_384),
      );
    },
  };
};

const fileChanges = ["mkdir", "rename", "rm", "rmdir", "unlink", "writeFile"] as const;

/**
 * Runs `step` as a process that dies at the file change `dies` picks: that change and every later one
 * fail without effect. `torn` picks the ways that change itself can stop part way (a file missing its
 * end, a folder deleted down to one of its entries); 0 leaves it undone.
 */
const runUntilDeath = async (
  step: () => Promise<unknown>,
  dies: (change: number) => boolean,
  torn = 0,
) => {
  const fsp = NodeFS.promises as unknown as Record<
    string,
    (target: string, ...rest: unknown[]) => Promise<unknown>
  >;
  const originals = Object.fromEntries(fileChanges.map((name) => [name, fsp[name]!]));
  let changes = 0;
  let died = false;
  let waysToTear = 0;
  const tear = async (name: string, target: string, body: unknown, options: unknown) => {
    if (name === "writeFile" && String(body).length > 1) {
      waysToTear = 1;
      if (torn === 1) await originals.writeFile!(target, String(body).slice(0, -1), options);
    }
    if (name === "rm" && NodeFS.existsSync(target)) {
      const entries = NodeFS.readdirSync(target);
      waysToTear = entries.length > 1 ? entries.length : 0;
      if (torn > 0)
        for (const entry of entries.toSpliced(torn - 1, 1))
          await originals.rm!(NodePath.join(target, entry), { recursive: true });
    }
  };
  for (const name of fileChanges)
    fsp[name] = async (target, ...rest) => {
      if (!died && !dies(++changes)) return originals[name]!(target, ...rest);
      if (!died) {
        died = true;
        await tear(name, target, rest[0], rest[1]);
      }
      throw new Error("the process is gone");
    };
  NodeModule.syncBuiltinESMExports();
  try {
    await step().catch((error: unknown) => {
      if (!died) throw error;
    });
  } finally {
    Object.assign(fsp, originals);
    NodeModule.syncBuiltinESMExports();
  }
  return { died, waysToTear };
};

/** Kills `step` at each of its file changes in turn, in every way that change can stop. */
const atEveryDeath = async (scenario: {
  readonly before?: () => Promise<unknown>;
  readonly step: () => Promise<unknown>;
  readonly after: () => Promise<unknown>;
  readonly first?: number;
  readonly stride?: number;
}) => {
  let deaths = 0;
  for (let at = scenario.first ?? 1; ; at += scenario.stride ?? 1)
    for (let torn = 0, ways = 0; torn <= ways; torn++) {
      await scenario.before?.();
      const { died, waysToTear } = await runUntilDeath(scenario.step, (n) => n === at, torn);
      await scenario.after();
      if (!died) return deaths;
      deaths++;
      ways = waysToTear;
    }
};

it.skipIf(isWindowsHost)(
  "puts back the archived dependencies whatever changed in the checkout since",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd, admin } = install;
    const proof = NodePath.join(admin, setup.setupProofName);
    for (const change of [
      install.pull,
      () => NodeFSP.appendFile(NodePath.join(cwd, "pnpm-lock.yaml"), "# edited\n"),
      () => NodeFSP.unlink(NodePath.join(cwd, "package.json")),
      () => NodeFSP.unlink(proof),
      () => NodeFSP.writeFile(proof, "{}"),
    ]) {
      expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
      await change();
      expect(await install.idleInstallBytes(project, cwd)).toBeGreaterThan(0);
      expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
      await install.expectInstalled();
      expect(await install.idleEntries()).toEqual([]);
      await install.undoPull();
    }
  },
);

it.skipIf(isWindowsHost)(
  "gives up a damaged archive, so setup can install the dependencies again",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd, admin, rootModules } = install;
    const folder = NodePath.join(admin, "t3-idle-install-v1");
    const archive = NodePath.join(folder, "dependencies.tar.gz");
    const receipt = NodePath.join(folder, "receipt.json");
    for (const damage of [
      () => NodeFSP.appendFile(archive, "x"),
      () => NodeFSP.unlink(archive),
      () => NodeFSP.writeFile(receipt, "{"),
      () => NodeFSP.unlink(receipt),
    ]) {
      expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
      await damage();
      // Setup installs nothing where a folder is left, even one that holds only a tool's cache.
      await NodeFSP.mkdir(NodePath.join(rootModules, ".cache/tool"), { recursive: true });
      expect(await install.restoreIdleInstall(project, cwd)).toBe(false);
      expect(await install.idleEntries()).toEqual([]);
      expect(await install.restoreIdleInstall(project, cwd)).toBeNull();
      await expect(NodeFSP.lstat(rootModules)).rejects.toMatchObject({ code: "ENOENT" });
      await install.reinstall();
    }
  },
);

it.skipIf(isWindowsHost).each([
  ["a folder with files of its own", async () => undefined],
  ["a setup proof it cannot read", (proof: string) => NodeFSP.writeFile(proof, "{}")],
])("leaves %s to setup when the archive is damaged", async (_name, change) => {
  const install = await twoRootInstall();
  const { project, cwd, admin, rootModules } = install;
  expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
  await NodeFSP.unlink(NodePath.join(admin, "t3-idle-install-v1/receipt.json"));
  await NodeFSP.mkdir(rootModules);
  await NodeFSP.writeFile(NodePath.join(rootModules, "own.js"), "mine");
  await change(NodePath.join(admin, setup.setupProofName));

  expect(await install.restoreIdleInstall(project, cwd)).toBe(false);

  expect(await install.idleEntries()).toEqual([]);
  expect(await NodeFSP.readFile(NodePath.join(rootModules, "own.js"), "utf8")).toBe("mine");
});

// Two halves, because each death takes a whole archive to reach.
it.skipIf(isWindowsHost).each([1, 2])(
  "finishes or undoes an archive whose process died at any file change (every second one from %i)",
  async (first) => {
    const install = await twoRootInstall();
    const { project, cwd } = install;
    let finished = 0;
    const deaths = await atEveryDeath({
      first,
      stride: 2,
      step: () => install.releaseIdleInstall(project, cwd, async () => true),
      after: async () => {
        if ((await install.idleInstallBytes(project, cwd)) !== null) {
          finished++;
          expect(await install.idleEntries()).toEqual(["t3-idle-install-v1"]);
          expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
        }
        await install.expectInstalled();
        expect(await install.idleEntries()).toEqual([]);
      },
    });
    expect(deaths).toBeGreaterThan(8);
    expect(finished).toBeGreaterThan(1);
  },
);

it.skipIf(isWindowsHost)(
  "finishes a restore whose process died at any file change, in a checkout that moved on",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd } = install;
    expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
    const archived = await install.saveIdleEntries();
    await install.pull();
    const deaths = await atEveryDeath({
      before: archived,
      step: () => install.restoreIdleInstall(project, cwd),
      after: async () => {
        await install.restoreIdleInstall(project, cwd);
        await install.expectInstalled();
        expect(await install.idleEntries()).toEqual([]);
      },
    });
    expect(deaths).toBeGreaterThan(10);
  },
);

/** Leaves both folders set aside, as a process does that dies before it can confirm the archive. */
const dieWithInstallSetAside = async (
  install: Awaited<ReturnType<typeof twoRootInstall>>,
  meanwhile: () => Promise<unknown> = async () => undefined,
) => {
  let visits = 0;
  await runUntilDeath(
    () =>
      install.releaseIdleInstall(install.project, install.cwd, async () => {
        visits++;
        return true;
      }),
    () => visits === 2,
  );
  expect(await install.idleEntries()).toEqual([
    "t3-idle-install-v1",
    "t3-idle-install-v1-original",
  ]);
  await meanwhile();
};

it.skipIf(isWindowsHost)(
  "undoes an interrupted archive although its recovery died at any file change too",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd } = install;
    await dieWithInstallSetAside(install);
    const setAside = await install.saveIdleEntries();
    await install.pull();
    const deaths = await atEveryDeath({
      before: setAside,
      step: () => install.idleInstallBytes(project, cwd),
      after: async () => {
        expect(await install.idleInstallBytes(project, cwd)).toBeNull();
        await install.expectInstalled();
        expect(await install.idleEntries()).toEqual([]);
      },
    });
    expect(deaths).toBeGreaterThan(5);
  },
);

it.skipIf(isWindowsHost)("keeps an edit made after a restore died part way", async () => {
  const install = await twoRootInstall();
  const { project, cwd, rootModules, webModules } = install;
  const file = NodePath.join(rootModules, "pkg.js");
  expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
  await runUntilDeath(
    () => install.restoreIdleInstall(project, cwd),
    () => NodeFS.existsSync(rootModules),
  );
  await expect(NodeFSP.lstat(webModules)).rejects.toMatchObject({ code: "ENOENT" });
  await NodeFSP.appendFile(file, "\n// user edit");

  await install.restoreIdleInstall(project, cwd);

  expect(await NodeFSP.readFile(file, "utf8")).toMatch(/\/\/ user edit$/);
  expect(await NodeFSP.readdir(webModules)).toEqual(["web.js"]);
  expect(await install.idleEntries()).toEqual([]);
  // The edited folder no longer matches its proof, so it is never archived again.
  expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(false);
});

it.skipIf(isWindowsHost)("lets the next process take over from one that was killed", async () => {
  const install = await twoRootInstall();
  const { project, cwd, rootModules, webModules } = install;
  const modulePath = NodePath.resolve(import.meta.dirname, "install-worktree-dependencies.ts");
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as NodeFS from "node:fs";
       import * as NodeModule from "node:module";
       const { rename } = NodeFS.promises;
       NodeFS.promises.rename = async (from, to) => {
         await rename(from, to);
         if (to.includes("t3-idle-install-v1-original")) process.kill(process.pid, "SIGKILL");
       };
       NodeModule.syncBuiltinESMExports();
       const { releaseIdleInstall } = await import(${JSON.stringify(modulePath)});
       await releaseIdleInstall(process.argv[1], process.argv[2], async () => true);`,
      project,
      cwd,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const signal = await new Promise((resolve) =>
    child.once("close", (_code, name) => resolve(name)),
  );
  expect({ signal, stderr }).toEqual({ signal: "SIGKILL", stderr: "" });
  await expect(NodeFSP.lstat(rootModules)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await NodeFSP.readdir(webModules)).toEqual(["web.js"]);

  expect(await install.reconcileIdleInstall(project, cwd)).toBe(true);

  await install.expectInstalled();
  expect(await install.idleEntries()).toEqual([]);
});

it.skipIf(isWindowsHost)(
  "puts set-aside dependencies back over a folder where a tool only recreated its cache",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd, rootModules, webModules } = install;
    const recreateCaches = async () => {
      await NodeFSP.mkdir(NodePath.join(rootModules, ".vite/deps"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(rootModules, ".vite/deps/_metadata.json"), "{}");
      await NodeFSP.mkdir(webModules, { recursive: true });
    };

    // A process death part way, then a tool that was still running in the folder.
    await dieWithInstallSetAside(install, recreateCaches);
    expect(await install.idleInstallBytes(project, cwd)).toBeNull();
    await install.expectInstalled();
    expect(await install.idleEntries()).toEqual([]);

    // The same tool while the release that moved the folders away is still running.
    let visits = 0;
    expect(
      await install.releaseIdleInstall(project, cwd, async () => {
        if (++visits === 1) return true;
        await recreateCaches();
        return false;
      }),
    ).toBe(false);
    await install.expectInstalled();
    expect(await install.idleEntries()).toEqual([]);

    // After the release, when only the archive is left. Asking for its size deletes nothing.
    expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
    await recreateCaches();
    expect(await install.idleInstallBytes(project, cwd)).toBeGreaterThan(0);
    expect(await NodeFSP.readdir(rootModules)).toEqual([".vite"]);
    expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
    await install.expectInstalled();
    expect(await install.idleEntries()).toEqual([]);
  },
);

it.skipIf(isWindowsHost)(
  "keeps the set-aside dependencies and names the folder that blocks their return",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd, admin, rootModules, webModules } = install;
    const own = NodePath.join(webModules, "own.js");
    const blocked = new RegExp(`put .* back at ${RegExp.escape(webModules)}\\.`);
    let visits = 0;
    await expect(
      install.releaseIdleInstall(project, cwd, async () => {
        if (++visits === 1) return true;
        await NodeFSP.mkdir(webModules);
        await NodeFSP.writeFile(own, "mine");
        return false;
      }),
    ).rejects.toThrow(blocked);

    // Every entry refuses the same way and deletes nothing, for as long as the folder is there.
    for (const enter of [
      install.idleInstallBytes,
      install.restoreIdleInstall,
      install.reconcileIdleInstall,
      (root: string, worktree: string) =>
        install.releaseIdleInstall(root, worktree, async () => true),
    ])
      await expect(enter(project, cwd)).rejects.toThrow(blocked);
    expect(await NodeFSP.readFile(own, "utf8")).toBe("mine");
    expect(await install.idleEntries()).toEqual([
      "t3-idle-install-v1",
      "t3-idle-install-v1-original",
    ]);
    expect(
      await NodeFSP.readFile(
        NodePath.join(admin, "t3-idle-install-v1-original/apps/web/node_modules/web.js"),
        "utf8",
      ),
    ).toBe("web-dep".repeat(16_384));
    // The folder nothing blocks is already back.
    expect(await NodeFSP.readdir(rootModules)).toEqual(["pkg.js"]);

    const elsewhere = NodePath.join(cwd, "../moved-away");
    await NodeFSP.rename(webModules, elsewhere);
    expect(await install.idleInstallBytes(project, cwd)).toBeNull();
    await install.expectInstalled();
    expect(await install.idleEntries()).toEqual([]);

    // An archived install names what is in its way too.
    expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
    await NodeFSP.rename(elsewhere, webModules);
    await expect(install.restoreIdleInstall(project, cwd)).rejects.toThrow(blocked);
    expect(await NodeFSP.readFile(own, "utf8")).toBe("mine");
    await NodeFSP.rm(NodePath.dirname(webModules), { recursive: true });

    // A link in place of the package folder leads out of the checkout.
    const outside = NodePath.join(cwd, "../outside");
    await NodeFSP.mkdir(outside);
    await NodeFSP.symlink(outside, NodePath.dirname(webModules));
    await expect(install.restoreIdleInstall(project, cwd)).rejects.toThrow(blocked);
    expect(await NodeFSP.readdir(outside)).toEqual([]);
    await NodeFSP.unlink(NodePath.dirname(webModules));
    expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
    await install.expectInstalled();
  },
);

/** A folder with a file in it that its owner has no permission to delete. */
const lockedFolder = async (folder: string) => {
  await NodeFSP.mkdir(folder, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(folder, "index.js"), "locked");
  await NodeFSP.chmod(folder, 0o555);
  onTestFinished(async () => {
    if (NodeFS.existsSync(folder)) await NodeFSP.chmod(folder, 0o755);
  });
};

it.skipIf(isWindowsHost)("never archives a folder that nothing can be deleted from", async () => {
  const install = await twoRootInstall();
  const { project, cwd, rootModules } = install;
  const locked = NodePath.join(rootModules, "pkg");
  await install.reinstall(() => lockedFolder(locked));

  expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(false);

  expect(await install.idleEntries()).toEqual([]);
  expect(await install.restoreIdleInstall(project, cwd)).toBeNull();
  expect(await NodeFSP.readdir(locked)).toEqual(["index.js"]);
});

it.skipIf(isWindowsHost)("deletes a leftover copy whose folders are read-only", async () => {
  const { idleEntries, idleInstallBytes, project, cwd, admin } = await twoRootInstall();
  // One package folder is named like the lock file of a stage.
  const stage = NodePath.join(admin, "t3-idle-install-v1-stage-left");
  await NodeFSP.mkdir(stage, { mode: 0o700 });
  await lockedFolder(NodePath.join(stage, "operation/node_modules/pkg"));

  expect(await idleInstallBytes(project, cwd)).toBeNull();

  expect(await idleEntries()).toEqual([]);
});

it.skipIf(isWindowsHost)(
  "clears a returned cache although its folders vanish while they are unlocked",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd, rootModules } = install;
    expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
    const cache = NodePath.join(rootModules, ".cache");
    for (const name of ["before-unlock", "before-listing", "stays"])
      await NodeFSP.mkdir(NodePath.join(cache, name), { recursive: true });
    // Node reports the first folder it may not delete while it is still deleting the others.
    const { chmod, rm } = NodeFS.promises;
    let refused = false;
    NodeFS.promises.rm = async (target, options) => {
      if (refused || target !== cache) return rm(target, options);
      refused = true;
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    };
    NodeFS.promises.chmod = async (target, mode) => {
      const vanish = () => rm(target, { recursive: true });
      if (target === NodePath.join(cache, "before-unlock")) await vanish();
      await chmod(target, mode);
      if (target === NodePath.join(cache, "before-listing")) await vanish();
    };
    NodeModule.syncBuiltinESMExports();
    try {
      expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
    } finally {
      Object.assign(NodeFS.promises, { chmod, rm });
      NodeModule.syncBuiltinESMExports();
    }

    expect(refused).toBe(true);
    await install.expectInstalled();
    expect(await install.idleEntries()).toEqual([]);
  },
);

/** Runs `step` while the system refuses to delete any copy of the dependencies `refuses` picks. */
const whileUndeletable = async <T>(refuses: () => boolean, step: () => Promise<T>) => {
  const { rm } = NodeFS.promises;
  NodeFS.promises.rm = async (target, options) => {
    if (refuses() && String(target).includes("t3-idle-install-v1") && options?.recursive)
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    return rm(target, options);
  };
  NodeModule.syncBuiltinESMExports();
  try {
    return await step();
  } finally {
    NodeFS.promises.rm = rm;
    NodeModule.syncBuiltinESMExports();
  }
};

it.skipIf(isWindowsHost)(
  "goes on without a leftover copy that cannot be deleted, and makes no second one",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd } = install;
    const release = () => install.releaseIdleInstall(project, cwd, async () => true);
    await whileUndeletable(
      () => true,
      async () => {
        // The trial copy shows it before anything is moved out of the checkout.
        await expect(release()).rejects.toThrow("not permitted");
        await install.expectInstalled();
        expect(await install.idleEntries()).toHaveLength(1);
        expect(await install.idleInstallBytes(project, cwd)).toBeNull();
        expect(await install.restoreIdleInstall(project, cwd)).toBeNull();
        expect(await install.reconcileIdleInstall(project, cwd)).toBe(false);
        expect(await release()).toBe(false);
        expect(await install.idleEntries()).toHaveLength(1);
      },
    );

    // The set-aside originals, once the archive is confirmed, and then the used archive.
    let visits = 0;
    expect(
      await whileUndeletable(
        () => visits === 2,
        () =>
          install.releaseIdleInstall(project, cwd, async () => {
            visits++;
            return true;
          }),
      ),
    ).toBe(true);
    expect(await install.idleEntries()).toHaveLength(2);
    await whileUndeletable(
      () => true,
      async () => {
        expect(await install.idleInstallBytes(project, cwd)).toBeGreaterThan(0);
        expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
        await install.expectInstalled();
        expect(await install.restoreIdleInstall(project, cwd)).toBeNull();
      },
    );

    expect(await install.reconcileIdleInstall(project, cwd)).toBe(false);
    expect(await install.idleEntries()).toEqual([]);
    await install.expectInstalled();
    expect(await release()).toBe(true);
  },
);

it.skipIf(isWindowsHost)(
  "names a locked dependency folder in the checkout and leaves what its cache links to alone",
  async () => {
    const install = await twoRootInstall();
    const { project, cwd, rootModules } = install;
    expect(await install.releaseIdleInstall(project, cwd, async () => true)).toBe(true);
    const outside = NodePath.join(cwd, "../shared-cache");
    await lockedFolder(outside);
    await NodeFSP.mkdir(rootModules);
    await NodeFSP.symlink(outside, NodePath.join(rootModules, ".cache"));
    await NodeFSP.chmod(rootModules, 0o555);
    onTestFinished(() => NodeFSP.chmod(rootModules, 0o755));

    await expect(install.restoreIdleInstall(project, cwd)).rejects.toThrow(
      new RegExp(`put .* back at ${RegExp.escape(rootModules)}\\.`),
    );

    expect((await NodeFSP.stat(outside)).mode & 0o777).toBe(0o555);
    await NodeFSP.chmod(rootModules, 0o755);
    expect(await install.restoreIdleInstall(project, cwd)).toBe(true);
    await install.expectInstalled();
    expect(await NodeFSP.readdir(outside)).toEqual(["index.js"]);
  },
);
