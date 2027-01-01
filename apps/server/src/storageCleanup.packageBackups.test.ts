// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "./config.ts";
import { BackupLinks, verifyCopies } from "./workspace/worktreeBackup.ts";
import { queueWorktreeRelease, recoverInterruptedWorktree } from "./workspace/worktreeRelease.ts";
import {
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  decodeReleaseRequest,
} from "./workspace/WorktreeOwnershipStore.ts";
import { setupProofName } from "../../../scripts/lib/worktree-setup-proof.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  DAY_MS,
  at,
  cleanupFixture,
  runCleanupTest,
  sealTestInstall,
  shell,
} from "./storageCleanup.testkit.ts";

const packageRelease = Effect.fn("test.packageRelease")(function* () {
  const fixture = yield* cleanupFixture(undefined, true);
  fixture.disable();
  const runId = RunId.make("delivered");
  const owner = shell({
    branch: "feature",
    worktreePath: fixture.worktree,
    status: "completed",
    latestRunId: runId,
    latestRunCompletedAt: at(0),
  });
  fixture.setThreads([owner]);
  const modules = NodePath.join(fixture.worktree, "node_modules");
  yield* fixture.fs.makeDirectory(modules);
  const source = NodePath.join(modules, "package");
  const store = NodePath.join(fixture.repo, "store");
  yield* fixture.fs.writeFileString(store, "local edits");
  yield* fixture.fs.link(store, source);
  const input = {
    stateDir: fixture.config.stateDir,
    threadId: owner.id,
    runId,
    worktreePath: fixture.worktree,
    durableRef: "refs/heads/main",
  };
  yield* queueWorktreeRelease(input);
  return { ...fixture, source, store, modules, input: { ...input, saveIgnored: true } };
});

const withLinkLimit = (limit: bigint, link = NodeFSP.link) =>
  Effect.provideService(BackupLinks, { limit: async () => limit, link });

const pnpmAlias = "node_modules/.pnpm/pkg@file+modules+pkg/node_modules/pkg/src/index.ts";

// A pnpm file: dependency hard-links the tracked package folder into the virtual store.
const pnpmLinkedRelease = Effect.fn("test.pnpmLinkedRelease")(function* () {
  const fixture = yield* packageRelease();
  const { fs, worktree, repo, command } = fixture;
  const tracked = NodePath.join(worktree, "modules/pkg/src/index.ts");
  yield* fs.makeDirectory(NodePath.dirname(tracked), { recursive: true });
  yield* fs.writeFileString(tracked, "export {};\n");
  yield* command(worktree, ["add", "modules/pkg"]);
  yield* command(worktree, ["commit", "-m", "local package"]);
  yield* command(repo, ["merge", "--ff-only", "feature"]);
  const alias = NodePath.join(worktree, pnpmAlias);
  yield* fs.makeDirectory(NodePath.dirname(alias), { recursive: true });
  yield* fs.link(tracked, alias);
  return { ...fixture, tracked };
});

it.live.skipIf(isWindowsHost)(
  "releases a checkout whose pnpm file: dependency hard-linked tracked files, requeued too",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, tracked, input, service } = yield* pnpmLinkedRelease();

        const first = yield* queueWorktreeRelease(input);
        const requeued = yield* queueWorktreeRelease(input);
        const links = (yield* Effect.promise(() => NodeFSP.lstat(tracked))).nlink;
        const release = (yield* service.runNow).entries[0];

        expect(links).toBe(4);
        expect(release?.outcome, release?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
        for (const saved of [first.savedFiles!, requeued.savedFiles!])
          expect(yield* fs.readFileString(NodePath.join(saved, pnpmAlias))).toBe("export {};\n");
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "refuses a pnpm-linked tracked file that also has a name outside the checkout before any backup",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, repo, tracked, input, config } = yield* pnpmLinkedRelease();
        yield* fs.link(tracked, NodePath.join(repo, "elsewhere.ts"));
        const releases = NodePath.join(config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const before = yield* fs.readDirectory(releases);
        let links = 0;
        const counted = withLinkLimit(10n, async (from, to) => {
          links++;
          await NodeFSP.link(from, to);
        });

        const refusal = yield* Effect.flip(queueWorktreeRelease(input).pipe(counted));

        expect(refusal.message).toContain(
          `unverified hard links at "modules/pkg/src/index.ts". Its other name is "${pnpmAlias}": pnpm linked the package folder "modules/pkg" into node_modules. Replace each tracked file in that folder with its own copy (cp -p it to a new name, then move the copy over it). That changes the setup output, so release with --save-ignored.`,
        );
        expect(links).toBe(0);
        expect(yield* fs.readDirectory(releases)).toEqual(before);

        yield* fs.copyFile(tracked, `${tracked}.copy`);
        yield* fs.rename(`${tracked}.copy`, tracked);
        const { savedFiles } = yield* queueWorktreeRelease(input).pipe(counted);
        expect(savedFiles).toBeDefined();
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "releases a pnpm-linked tracked file with stricter permissions after its backup links the alias, requeued too",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, tracked, input, service, ownershipStore } =
          yield* pnpmLinkedRelease();
        yield* fs.chmod(tracked, 0o600);

        yield* queueWorktreeRelease(input);
        yield* queueWorktreeRelease(input);
        const queued = yield* decodeReleaseRequest(
          (yield* ownershipStore.getWorkspace(worktree))!.requestJson!,
        );
        const release = (yield* service.runNow).entries[0];

        expect(queued.trackedModesV1?.files.map(({ path, mode }) => [path, mode])).toEqual([
          ["modules/pkg/src/index.ts", 0o600],
        ]);
        expect(release?.outcome, release?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
);

describe.skipIf(isWindowsHost)("a setup-sealed pnpm-linked checkout", () => {
  it.live.each(["removal", "recovery"] as const)(
    "passes %s when requeued without --save-ignored after a backup",
    (step) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture(undefined, true);
          fixture.disable();
          const { fs, repo, worktree, command, service, ownershipStore } = fixture;
          const runId = RunId.make("sealed-pnpm");
          const owner = shell({
            status: "completed",
            branch: "feature",
            worktreePath: worktree,
            latestRunId: runId,
            latestRunCompletedAt: at(-DAY_MS),
            settledAt: at(-DAY_MS),
          });
          fixture.setThreads([owner]);
          yield* fs.writeFileString(NodePath.join(repo, ".gitignore"), ".t3/\nnode_modules/\n");
          yield* command(repo, ["add", ".gitignore"]);
          yield* command(repo, ["commit", "-m", "ignore setup"]);
          yield* command(worktree, ["merge", "--ff-only", "main"]);
          const tracked = NodePath.join(worktree, "modules/pkg/src/index.ts");
          yield* fs.makeDirectory(NodePath.dirname(tracked), { recursive: true });
          yield* fs.writeFileString(tracked, "export {};\n");
          yield* command(worktree, ["add", "modules/pkg"]);
          yield* command(worktree, ["commit", "-m", "local package"]);
          yield* command(repo, ["merge", "--ff-only", "feature"]);
          const alias = NodePath.join(worktree, pnpmAlias);
          yield* fs.makeDirectory(NodePath.dirname(alias), { recursive: true });
          yield* fs.link(tracked, alias);
          yield* fs.chmod(tracked, 0o600);
          const admin = yield* sealTestInstall(fixture);
          const input = {
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: worktree,
            durableRef: "refs/heads/main",
          };

          const backup = yield* queueWorktreeRelease({ ...input, saveIgnored: true });
          // Setup runs again after the backup: a fresh marker and proof, while the pnpm alias keeps its saved link.
          yield* fs.remove(NodePath.join(worktree, ".t3"), { recursive: true });
          yield* fs.remove(NodePath.join(worktree, "node_modules", "installed.js"));
          yield* fs.remove(NodePath.join(admin, setupProofName));
          yield* sealTestInstall(fixture);
          const requeued = yield* queueWorktreeRelease(input);
          const links = (yield* Effect.promise(() => NodeFSP.lstat(tracked))).nlink;
          const request = yield* decodeReleaseRequest(
            (yield* ownershipStore.getWorkspace(worktree))!.requestJson!,
          );
          const outcome =
            step === "removal"
              ? yield* service.runNow.pipe(
                  Effect.map(({ entries: [release] }) =>
                    release?.outcome === "removed" ? "removed" : release?.reason,
                  ),
                )
              : yield* Effect.gen(function* () {
                  yield* ownershipStore.setReleaseStage({
                    worktreePath: worktree,
                    state: "quarantined",
                    releaseStage: "releasing",
                  });
                  return yield* recoverInterruptedWorktree(worktree, repo, "feature", {
                    original: {
                      ...request,
                      backupDirectory: NodePath.join(
                        fixture.config.stateDir,
                        ServerConfig.WORKTREE_RELEASE_DIRECTORY,
                      ),
                    },
                  }).pipe(
                    Effect.match({
                      onFailure: (error) => error.message,
                      onSuccess: () => "recovered",
                    }),
                  );
                });

          expect([
            backup.savedFiles !== undefined,
            requeued.savedFiles,
            request.trackedModesV1?.files.length,
            links,
          ]).toEqual([true, undefined, 1, 3]);
          expect(outcome).toBe(step === "removal" ? "removed" : "recovered");
          expect(yield* fs.exists(worktree)).toBe(step === "recovery");
        }),
      ),
  );
});

it.live.skipIf(isWindowsHost)(
  "refuses staged changes beside stricter tracked modes before any backup",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, worktree, command, input } = yield* packageRelease();
        const regular = NodePath.join(worktree, "tracked.txt");
        yield* fs.writeFileString(regular, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        yield* fs.chmod(regular, 0o600);
        let links = 0;
        const counted = withLinkLimit(10n, async (from, to) => {
          links++;
          await NodeFSP.link(from, to);
        });

        const refusal = yield* Effect.flip(queueWorktreeRelease(input).pipe(counted));

        expect(refusal.message).toContain("Check for staged changes.");
        expect(links).toBe(0);
      }),
    ),
);

it.live.skipIf(isWindowsHost)("releases stricter tracked modes only as queued", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const store = yield* WorktreeOwnershipStore;
      const local = yield* FileSystem.FileSystem;
      let changeAtClaim = true;
      const { fs, worktree, command, repo, input, service } = yield* packageRelease().pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...store,
          claimRelease: (claim) =>
            store.claimRelease(claim).pipe(
              Effect.tap((result) =>
                Effect.gen(function* () {
                  if (!changeAtClaim || !result.claimed || claim.stage !== "releasing") return;
                  changeAtClaim = false;
                  yield* local
                    .chmod(NodePath.join(claim.worktreePath, "tracked.txt"), 0o644)
                    .pipe(Effect.orDie);
                }),
              ),
            ),
        }),
      );
      const regular = NodePath.join(worktree, "tracked.txt");
      const executable = NodePath.join(worktree, "run");
      yield* fs.writeFileString(executable, "run\n");
      yield* fs.chmod(executable, 0o755);
      yield* command(worktree, ["add", "--chmod=+x", "run"]);
      yield* command(worktree, ["commit", "-m", "executable"]);
      yield* command(repo, ["merge", "--ff-only", "feature"]);
      yield* fs.chmod(regular, 0o600);
      yield* queueWorktreeRelease(input);
      expect((yield* service.runNow).entries[0]?.outcome).toBe("kept");
      expect(changeAtClaim).toBe(false);
      expect((yield* fs.stat(regular)).mode & 0o777).toBe(0o644);
      expect((yield* fs.stat(executable)).mode & 0o777).toBe(0o755);
      yield* queueWorktreeRelease(input);
      const entry = (yield* service.runNow).entries[0];
      expect(entry?.outcome, entry?.reason).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
      expect((yield* store.getWorkspace(worktree))?.releaseStage).toBe("released");
    }),
  ),
);

it.live("releases linked and copied package aliases together during Windows removal", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, modules, store, input, service, worktree } = yield* packageRelease();
      yield* fs.link(store, NodePath.join(modules, "linked"));
      const busy = NodePath.join(modules, "busy");
      yield* fs.writeFileString(busy, "busy package");
      yield* fs.link(busy, NodePath.join(modules, "busy-2"));
      yield* fs.link(busy, NodePath.join(modules, "busy-3"));
      const capture = yield* queueWorktreeRelease(input).pipe(withLinkLimit(6n));
      expect(capture.independentCopies).toBe(1);
      const release = (yield* service.runNow).entries[0];
      expect(release?.outcome, release?.reason).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
      for (const name of ["linked", "package", "busy", "busy-2", "busy-3"]) {
        expect(
          yield* fs.readFileString(NodePath.join(capture.savedFiles!, "node_modules", name)),
        ).toBe(name.startsWith("busy") ? "busy package" : "local edits");
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live("releases a large package with just one checkout name during Windows removal", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, source, input, service, worktree } = yield* packageRelease();
      const size = 512 * 1024 ** 2 + 1;
      yield* Effect.promise(() => NodeFSP.truncate(source, size));
      const capture = yield* queueWorktreeRelease(input);
      expect(capture.independentCopies).toBe(0);
      const release = (yield* service.runNow).entries[0];
      expect(release?.outcome, release?.reason).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
      const saved = NodePath.join(capture.savedFiles!, "node_modules", "package");
      expect((yield* Effect.promise(() => NodeFSP.lstat(saved))).size).toBe(size);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each([8, 127])("keeps linking when LINK_MAX is the generic value %i", (limit) =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, repo, input, store } = yield* packageRelease();
      for (let i = 2; i < limit; i++) yield* fs.link(store, NodePath.join(repo, String(i)));
      const capture = yield* queueWorktreeRelease(input).pipe(withLinkLimit(BigInt(limit)));
      expect(capture.independentCopies).toBe(0);
      expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(limit + 1);
    }),
  ),
);

it.live.each(["unchanged", "changed"] as const)(
  "rolls back only redundant independent package aliases after publication fails (%s)",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fs, input, ownershipStore, modules, store, worktree } = yield* packageRelease();
        yield* fs.link(store, NodePath.join(modules, "alias"));
        yield* fs.writeFileString(NodePath.join(modules, "other"), "linked");
        const previous = yield* ownershipStore.getWorkspace(worktree);
        let saved: string | undefined;
        yield* queueWorktreeRelease(input).pipe(
          withLinkLimit(4n),
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            queueRelease: ({ request }) =>
              Effect.gen(function* () {
                saved = request.savedFiles;
                if (kind === "changed")
                  yield* fs.writeFileString(store, "later edits").pipe(Effect.orDie);
                return yield* new WorktreeOwnershipError({
                  operation: "queueRelease",
                  detail: "simulated publication failure",
                });
              }),
          }),
          Effect.flip,
        );
        expect(saved).toBeDefined();
        expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(
          previous?.requestJson,
        );
        expect(yield* fs.exists(saved!)).toBe(kind === "changed");
        if (kind === "changed") {
          expect(yield* fs.readFileString(NodePath.join(saved!, "node_modules", "alias"))).toBe(
            "local edits",
          );
          expect(yield* fs.readFileString(store)).toBe("later edits");
        }
      }),
    ),
);

it.live.each(["last free link", "two names", "mid-capture EMLINK"] as const)(
  "keeps independent package backups through owner release and retry (%s)",
  (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* packageRelease();
        const { fs, modules, source, store, input, worktree } = fixture;
        const aliases = scenario === "last free link" ? 1 : 2;
        if (aliases === 2) {
          yield* fs.makeDirectory(NodePath.join(modules, "nested"));
          yield* fs.link(store, NodePath.join(modules, "nested", "second"));
        }
        let attempts = 0;
        const racing = scenario === "mid-capture EMLINK";
        const capture = queueWorktreeRelease(input).pipe(
          withLinkLimit(racing ? 10n : BigInt(aliases + 2), async (from, to) => {
            if (++attempts === 2)
              throw Object.assign(new Error("concurrent install"), { code: "EMLINK" });
            await NodeFSP.link(from, to);
          }),
        );
        const first = yield* capture;
        expect(attempts).toBe(racing ? 2 : 0);
        expect(first.independentCopies).toBe(1);
        const saved = NodePath.join(first.savedFiles!, "node_modules", "package");
        expect((yield* Effect.promise(() => NodeFSP.lstat(saved))).nlink).toBe(aliases);
        expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(aliases + 1);
        fixture.setOpenSessionCwd(worktree);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(
          /session is still open/i,
        );
        fixture.setOpenSessionCwd(null);
        yield* fs.writeFileString(store, "later edits");
        const held = (yield* fixture.service.runNow).entries[0];
        expect(held?.outcome).toBe("kept");
        expect(held?.reason).not.toContain(worktree);
        expect(held?.reason).toContain("--save-ignored");
        expect(yield* fs.readFileString(source)).toBe("later edits");
        expect(yield* fs.readFileString(saved)).toBe("local edits");
        const retry = yield* queueWorktreeRelease(input).pipe(withLinkLimit(3n));
        const removed = (yield* fixture.service.runNow).entries[0];
        expect(removed?.outcome, removed?.reason).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.readFileString(saved)).toBe("local edits");
        const recovered = NodePath.join(fixture.repo, "restored");
        yield* fs.copy(NodePath.join(retry.savedFiles!, "node_modules"), recovered);
        expect(yield* fs.readFileString(NodePath.join(recovered, "package"))).toBe("later edits");
        if (aliases === 2)
          expect(yield* fs.readFileString(NodePath.join(recovered, "nested", "second"))).toBe(
            "later edits",
          );
      }),
    ),
);

it.live.skipIf(isWindowsHost)(
  "rechecks a retained package's provenance after its source is gone",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { input, ownershipStore, worktree, fs, source } = yield* packageRelease();
        const { savedFiles } = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
        const row = yield* ownershipStore.getWorkspace(worktree);
        const request = yield* decodeReleaseRequest(row!.requestJson!);
        const [copy] = request.savedCopiesV1!;
        expect(copy!.provenance).toMatch(/^[a-f0-9]{64}$/);
        yield* fs.remove(source);
        const verify = (provenance: string) =>
          verifyCopies(
            worktree,
            savedFiles!,
            [{ ...copy!, provenance }],
            AbortSignal.timeout(10000),
            () => false,
          );
        yield* Effect.promise(() => verify(copy!.provenance!));
        yield* Effect.promise(() =>
          expect(verify("0".repeat(64))).rejects.toMatchObject({
            relativePath: copy!.names[0],
            onSavedCopy: true,
            cause: { safeReason: "file provenance changed" },
          }),
        );
      }),
    ),
);

it.live("rolls back a failed package capture without replacing the prior owner request", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, worktree, input, ownershipStore, modules, store } = yield* packageRelease();
      yield* fs.link(store, NodePath.join(modules, "alias"));
      const previous = yield* ownershipStore.getWorkspace(worktree);
      let linked = false;
      const failure = yield* queueWorktreeRelease(input).pipe(
        withLinkLimit(10n, async (from, to) => {
          if (linked) throw Object.assign(new Error(String(from)), { code: "ENOSPC" });
          await NodeFSP.link(from, to);
          linked = true;
        }),
        Effect.flip,
      );
      expect(failure.message).toMatch(/disk space.*--save-ignored/);
      expect(failure.message).not.toContain(worktree);
      expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(
        previous?.requestJson,
      );
      expect(yield* ownershipStore.listBackups()).toEqual([]);
      expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(3);
      expect(yield* fs.readFileString(store)).toBe("local edits");
    }),
  ),
);

it.live("keeps the previous request when package backup is interrupted", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { fs, worktree, input, ownershipStore, source } = yield* packageRelease();
      const previous = yield* ownershipStore.getWorkspace(worktree);
      const start = Promise.withResolvers<void>();
      const saving = yield* queueWorktreeRelease(input).pipe(
        Effect.provideService(BackupLinks, {
          link: NodeFSP.link,
          limit: async (_, signal) => {
            start.resolve();
            return new Promise<bigint>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        }),
        Effect.forkChild,
      );
      yield* Effect.promise(() => start.promise);
      yield* Fiber.interrupt(saving);
      expect((yield* ownershipStore.getWorkspace(worktree))?.requestJson).toBe(
        previous?.requestJson,
      );
      expect(yield* ownershipStore.listBackups()).toEqual([]);
      expect(yield* fs.readFileString(source)).toBe("local edits");
    }),
  ),
);

it.live("rechecks copied bytes even when size and modification time match", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* packageRelease();
      const { input, store, fs, source } = fixture;
      const time = 1700000000;
      yield* Effect.promise(() => NodeFSP.utimes(store, time, time));
      const result = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
      const saved = NodePath.join(result.savedFiles!, "node_modules", "package");
      yield* fs.writeFileString(saved, "other edits");
      yield* Effect.promise(() => NodeFSP.utimes(saved, time, time));
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      expect(yield* fs.readFileString(source)).toBe("local edits");
    }),
  ),
);

it.live.skipIf(!isLinuxHost && !isWindowsHost)(
  "keeps a copied package while a writer holds an external alias",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* packageRelease();
        yield* queueWorktreeRelease(fixture.input).pipe(withLinkLimit(2n));
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* fixture.fs.open(fixture.store, { flag: "r+" });
            expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
            expect(yield* fixture.fs.exists(fixture.source)).toBe(true);
          }),
        );
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
      }),
    ),
);

it.live.skipIf(isWindowsHost)("preserves permissions and holds a changed package mode", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* packageRelease();
      const { input, source, fs } = fixture;
      yield* fs.chmod(source, 0o750);
      const result = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
      const saved = NodePath.join(result.savedFiles!, "node_modules", "package");
      expect((yield* fs.stat(saved)).mode & 0o777).toBe(0o750);
      yield* fs.chmod(source, 0o700);
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      expect((yield* fs.stat(source)).mode & 0o777).toBe(0o700);
    }),
  ),
);

it.live.skipIf(!symlinksSupported)("refuses a symlink substituted for a package backup", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* packageRelease();
      const { input, store, fs, source } = fixture;
      const result = yield* queueWorktreeRelease(input).pipe(withLinkLimit(2n));
      const saved = NodePath.join(result.savedFiles!, "node_modules", "package");
      yield* fs.remove(saved);
      yield* fs.symlink(store, saved);
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      expect(yield* fs.readFileString(source)).toBe("local edits");
    }),
  ),
);

it.live.skipIf(!isLinuxHost || NodeFS.statfsSync(NodeOS.tmpdir()).type !== 0xef53)(
  "releases a package at the ext4 hard-link limit and restores independent aliases",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* packageRelease();
        const { fs, modules, store, repo, input } = fixture;
        yield* fs.link(store, NodePath.join(modules, "alias"));
        const links = yield* fs.makeTempDirectoryScoped({ directory: repo });
        const ceiling = 65_000;
        yield* Effect.sync(() => {
          for (let i = 3; i < ceiling; i++) NodeFS.linkSync(store, NodePath.join(links, String(i)));
        });
        yield* Effect.promise(() =>
          expect(NodeFSP.link(store, NodePath.join(links, "more"))).rejects.toMatchObject({
            code: "EMLINK",
          }),
        );
        const result = yield* queueWorktreeRelease(input);
        const backup = NodePath.join(result.savedFiles!, "node_modules");
        const saved = NodePath.join(backup, "package");
        const copy = yield* Effect.promise(() => NodeFSP.lstat(saved, { bigint: true }));
        expect(copy.nlink).toBe(2n);
        expect(result.savedAllocatedBytes).toBe(Number(copy.blocks * 512n));
        expect((yield* Effect.promise(() => NodeFSP.lstat(store))).nlink).toBe(ceiling);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
        yield* fs.writeFileString(store, "store changed");
        const restored = NodePath.join(repo, "recovered");
        yield* fs.copy(backup, restored);
        for (const name of ["package", "alias"])
          expect(yield* fs.readFileString(NodePath.join(restored, name))).toBe("local edits");
      }),
    ),
);

describe.skipIf(isWindowsHost)("physical links in ignored dependency trees", () => {
  it.live("preserves directory, file, dangling and external symlinks and holds a replacement", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("delivered");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const modules = NodePath.join(fixture.worktree, "node_modules");
        yield* fixture.fs.makeDirectory(modules);
        const external = NodePath.join(fixture.repo, "external-file");
        yield* fixture.fs.writeFileString(external, "outside");
        const targets = ["../vendor", "../tracked.txt", "../absent", external];
        for (let i = 0; i < 1024; i++)
          yield* fixture.fs.symlink(
            targets[i % targets.length]!,
            NodePath.join(modules, String(i)),
          );
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(/local data/i);
        const { savedFiles } = yield* queueWorktreeRelease({ ...input, saveIgnored: true });
        for (const [i, target] of targets.entries()) {
          const saved = NodePath.join(savedFiles!, "node_modules", String(i));
          const original = yield* Effect.promise(() =>
            NodeFSP.lstat(NodePath.join(modules, String(i)), { bigint: true }),
          );
          const copy = yield* Effect.promise(() => NodeFSP.lstat(saved, { bigint: true }));
          expect([copy.isSymbolicLink(), copy.dev, copy.ino]).toEqual([
            true,
            original.dev,
            original.ino,
          ]);
          expect(yield* fixture.fs.readLink(saved)).toBe(target);
        }
        const replaced = NodePath.join(modules, "0");
        yield* fixture.fs.remove(replaced);
        yield* fixture.fs.symlink(targets[0]!, replaced);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(/changed or lack/);
        yield* fixture.fs.remove(replaced);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fixture.fs.readFileString(external)).toBe("outside");
      }),
    ),
  );
});

it.live("disposes partial capture after a sibling directory fails inspection", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      const modules = NodePath.join(fixture.worktree, "node_modules");
      const nested = NodePath.join(modules, "local", ".git");
      yield* fixture.fs.makeDirectory(nested, { recursive: true });
      for (let i = 0; i < 128; i++)
        yield* fixture.fs.writeFileString(NodePath.join(modules, String(i)), "installed");
      const result = yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: "owner",
        runId: "run",
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
        saveIgnored: true,
      }).pipe(Effect.flip);
      expect(result.message).toMatch(/nested repositor.*--save-ignored/i);
      expect(result.message).not.toContain(fixture.worktree);
      expect(result.message).not.toContain(fixture.config.stateDir);
      expect(
        yield* fixture.fs.readDirectory(
          NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY),
        ),
      ).toEqual([]);
      expect(yield* fixture.fs.readFileString(NodePath.join(modules, "0"))).toBe("installed");
      expect(yield* fixture.fs.exists(nested)).toBe(true);
    }),
  ),
);

it.live.each(["redundant", "unique", "published"] as const)(
  "disposes only unpublished redundant backup links after a %s staging failure",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        const source = NodePath.join(fixture.worktree, ".env");
        yield* fixture.fs.writeFileString(source, "accepted");
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: "owner",
          runId: "run",
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        };
        const accepted = yield* queueWorktreeRelease(input);
        yield* fixture.fs.remove(source);
        yield* fixture.fs.writeFileString(source, "second");
        const second = yield* queueWorktreeRelease(input).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...fixture.ownershipStore,
            queueRelease: (queueInput) =>
              Effect.gen(function* () {
                if (kind === "published")
                  return yield* fixture.ownershipStore.queueRelease(queueInput);
                if (kind === "unique") yield* fixture.fs.remove(source);
                return yield* new WorktreeOwnershipError({
                  operation: "queueRelease",
                  worktreePath: queueInput.request.worktreePath,
                  detail: "simulated staging failure",
                });
              }),
          }),
          Effect.result,
        );
        expect(second._tag).toBe(kind === "published" ? "Success" : "Failure");
        expect(yield* fixture.fs.readFileString(NodePath.join(accepted.savedFiles!, ".env"))).toBe(
          "accepted",
        );
        const dir = NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const names = yield* fixture.fs.readDirectory(dir);
        const acceptedName = NodePath.basename(accepted.savedFiles!);
        const backups = names.filter(
          (name) => name.startsWith("saved-") && !name.endsWith(".json"),
        );
        const other = backups.filter((name) => name !== acceptedName);
        expect(other).toHaveLength(kind === "redundant" ? 0 : 1);
        expect(names.filter((name) => name.endsWith(".json"))).toEqual([]);
        if (other.length)
          expect(yield* fixture.fs.readFileString(NodePath.join(dir, other[0]!, ".env"))).toBe(
            "second",
          );
        const row = yield* fixture.ownershipStore.getWorkspace(fixture.worktree);
        expect(JSON.parse(row!.requestJson!).savedFiles).toBe(
          kind === "published" ? NodePath.join(dir, other[0]!) : accepted.savedFiles,
        );
      }),
    ),
);
