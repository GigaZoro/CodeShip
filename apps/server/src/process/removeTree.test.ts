// @effect-diagnostics nodeBuiltinImport:off -- Exercise real junctions and the child process lifetime.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as FileSystem from "effect/FileSystem";
import { makeFixtureDirectory } from "../testUtils/fixtureDirectory.ts";
import * as ServerConfig from "../config.ts";
import * as ReviewAssignmentRegistry from "../mcp/ReviewAssignmentRegistry.ts";
import { acquireAntigravityRuntimeTemp } from "../provider/antigravityAuthSupport.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { checkoutDirectoryIdentity } from "../vcs/worktreeRemoval.ts";
import { removeTree, temporaryTree } from "./removeTree.ts";

vi.mock("node:child_process", { spy: true });

it.live("finishes a turn's baseline checkpoint while both bulk deletions are running", () =>
  Effect.gen(function* () {
    const cwd = yield* makeFixtureDirectory();
    const fs = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (args: string[]) => driver.execute({ operation: "test.baseline", cwd, args });
    yield* git(["init", "-q"]);
    yield* fs.writeFileString(NodePath.join(cwd, "message.txt"), "before the turn");
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/baseline");
    const children = [0, 1].map(() => ({
      started: Promise.withResolvers<void>(),
      child: Object.assign(new NodeEvents.EventEmitter(), {
        stdin: new NodeStream.PassThrough(),
        stdout: new NodeStream.PassThrough(),
        stderr: new NodeStream.PassThrough(),
        kill: () => true,
      }),
    }));
    const launcher = vi.mocked(NodeChildProcess.spawn);
    for (const { started, child } of children) {
      const tree = yield* makeFixtureDirectory();
      launcher.mockImplementationOnce(() => {
        started.resolve();
        return child as unknown as NodeChildProcess.ChildProcess;
      });
      yield* removeTree(tree, { queue: "bulk" }).pipe(Effect.ignore, Effect.forkChild);
      yield* Effect.promise(() => started.promise);
    }
    const capture = yield* driver.checkpoints
      .captureCheckpoint({ cwd, checkpointRef })
      .pipe(Effect.forkChild);
    const beforeClose = yield* Fiber.await(capture).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.ensuring(
        Effect.sync(() => {
          for (const { child } of children) child.emit("close", 1, null);
          launcher.mockRestore();
        }),
      ),
    );
    yield* Fiber.join(capture);
    expect(Option.isSome(beforeClose)).toBe(true);
    expect((yield* git(["show", `${checkpointRef}:message.txt`])).stdout).toBe("before the turn");
    const objects = yield* fs.readDirectory(NodePath.join(cwd, ".git", "objects"));
    expect(objects.some((name) => name.startsWith("tmp_objdir-t3-checkpoint-"))).toBe(false);
  }).pipe(
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "baseline-" })),
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  ),
);

it.live(
  "opens a restricted review, finishes an account check temp cleanup, and removes missing paths and links while both bulk deletions are running",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const registry = yield* ReviewAssignmentRegistry.ReviewAssignmentRegistry;
      const base = yield* makeFixtureDirectory();
      const outside = NodePath.join(base, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(NodePath.join(outside, "keep"), "safe");
      const rootLink = NodePath.join(base, "root-link");
      yield* Effect.promise(() =>
        NodeFSP.symlink(outside, rootLink, isWindowsHost ? "junction" : "dir"),
      );
      const missingPath = NodePath.join(base, "missing");
      const runtimeTempRoot = NodePath.join(base, "antigravity-temp");
      yield* fs.makeDirectory(runtimeTempRoot);

      const handle = "assignment-blocked-bulk";
      const owner = ThreadId.make("thread-owner");
      const threadId = ThreadId.make("thread-reviewer");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      yield* registry.register({
        handle,
        owner,
        allowedReads: [{ handle, side: "head", path: "a.ts" }],
        read: async () => new TextEncoder().encode("ok\n"),
        record: async () => {},
      });

      const children = [0, 1].map(() => ({
        started: Promise.withResolvers<void>(),
        child: Object.assign(new NodeEvents.EventEmitter(), {
          stdin: new NodeStream.PassThrough(),
          stdout: new NodeStream.PassThrough(),
          stderr: new NodeStream.PassThrough(),
          kill: () => true,
        }),
      }));
      const launcher = vi.mocked(NodeChildProcess.spawn);
      for (const { started, child } of children) {
        const tree = yield* makeFixtureDirectory();
        launcher.mockImplementationOnce(() => {
          started.resolve();
          return child as unknown as NodeChildProcess.ChildProcess;
        });
        yield* removeTree(tree, { queue: "bulk" }).pipe(Effect.ignore, Effect.forkChild);
        yield* Effect.promise(() => started.promise);
      }

      const release = Effect.sync(() => {
        for (const { child } of children) child.emit("close", 1, null);
        launcher.mockRestore();
      });

      const foregroundWork = Effect.gen(function* () {
        const first = yield* registry.openSession({ threadId, handle, owner, providerInstanceId });
        const stale = NodePath.join(first.cwd, "stale.txt");
        yield* fs.writeFileString(stale, "old");
        const second = yield* registry.openSession({ threadId, handle, owner, providerInstanceId });
        expect(yield* fs.exists(stale)).toBe(false);
        expect(second.cwd).toBe(first.cwd);

        const runtimeDir = yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* acquireAntigravityRuntimeTemp(runtimeTempRoot);
            yield* fs.writeFileString(NodePath.join(dir, "probe.txt"), "ok");
            return dir;
          }),
        );
        expect(yield* fs.exists(runtimeDir)).toBe(false);

        yield* removeTree(missingPath, { queue: "bulk", force: true });
        yield* removeTree(rootLink, { queue: "bulk" });
        expect(yield* fs.exists(rootLink)).toBe(false);
        expect(yield* fs.readFileString(NodePath.join(outside, "keep"))).toBe("safe");
      });

      const work = yield* foregroundWork.pipe(Effect.forkChild);
      const beforeClose = yield* Fiber.await(work).pipe(
        Effect.timeoutOption("5 seconds"),
        Effect.ensuring(release),
      );
      yield* Fiber.join(work);
      expect(Option.isSome(beforeClose)).toBe(true);
    }).pipe(
      Effect.provide(ReviewAssignmentRegistry.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it.layer(NodeServices.layer)("tree removal", (it) => {
  it.effect("holds the workspace lease through cancellation until the last child pipe closes", () =>
    Effect.gen(function* () {
      const root = yield* makeFixtureDirectory();
      const started = Promise.withResolvers<void>();
      const stopping = Promise.withResolvers<void>();
      const child = Object.assign(new NodeEvents.EventEmitter(), {
        stdin: new NodeStream.PassThrough(),
        stdout: new NodeStream.PassThrough(),
        stderr: new NodeStream.PassThrough(),
        kill: () => {
          stopping.resolve();
          return true;
        },
      });
      const launcher = vi
        .mocked(NodeChildProcess.spawn)
        .mockImplementationOnce((_command, _args, options) => {
          options?.signal?.addEventListener("abort", () => stopping.resolve());
          started.resolve();
          return child as unknown as NodeChildProcess.ChildProcess;
        });
      yield* Effect.addFinalizer(() => Effect.sync(() => launcher.mockRestore()));
      const deletion = yield* withWorkspaceLease(root, removeTree(root, { queue: "bulk" })).pipe(
        Effect.forkChild,
      );
      yield* Effect.promise(() => started.promise);
      const stop = yield* Fiber.interrupt(deletion).pipe(Effect.forkChild);
      yield* Effect.promise(() => stopping.promise);
      const order: string[] = [];
      const competitor = yield* withWorkspaceLease(
        root,
        Effect.sync(() => order.push("start")),
      ).pipe(Effect.forkChild);
      child.emit("exit", null, "SIGKILL");
      yield* Effect.yieldNow;
      expect(deletion.pollUnsafe()).toBeUndefined();
      order.push("close");
      child.emit("close", null, "SIGKILL");
      yield* Fiber.join(stop);
      yield* Fiber.join(competitor);
      expect(order).toEqual(["close", "start"]);
    }),
  );

  it.effect.each(["bulk", "foreground"] as const)(
    "removes archives and nested links as leaves, including a link at the root (%s)",
    (queue) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* makeFixtureDirectory();
        const outside = NodePath.join(base, "outside");
        const sentinel = NodePath.join(outside, "keep");
        yield* fs.makeDirectory(outside);
        yield* fs.writeFileString(sentinel, "safe");
        const tree = NodePath.join(base, "a b & '$() 日本語");
        const modules = NodePath.join(tree, "node_modules");
        yield* fs.makeDirectory(modules, { recursive: true });
        // An ASAR containing one file named "f". Electron must treat the archive as a file.
        yield* fs.writeFile(
          NodePath.join(modules, "app.asar"),
          Buffer.from(
            "BAAAADAAAAAsAAAAJwAAAHsiZmlsZXMiOnsiZiI6eyJzaXplIjoxLCJvZmZzZXQiOiIwIn19fQB4",
            "base64",
          ),
        );
        const link = (name: string) =>
          Effect.promise(() => NodeFSP.symlink(outside, name, isWindowsHost ? "junction" : "dir"));
        yield* link(NodePath.join(modules, "linked"));
        yield* removeTree(tree, { queue });
        expect(yield* fs.exists(tree)).toBe(false);
        yield* link(tree);
        yield* removeTree(tree, { queue });
        expect(yield* fs.exists(tree)).toBe(false);
        expect(yield* fs.readFileString(sentinel)).toBe("safe");
        yield* removeTree(tree, { queue, force: true });
        expect((yield* Effect.flip(removeTree(tree, { queue }))).reason._tag).toBe("NotFound");
      }),
  );

  it.effect("keeps the original checkout pointer until the caller verifies removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* makeFixtureDirectory();
      const marker = NodePath.join(root, ".git");
      yield* fs.writeFileString(marker, "pointer");
      yield* fs.makeDirectory(NodePath.join(root, "sub", ".git"), { recursive: true });
      yield* Effect.flip(removeTree(root, { queue: "bulk", checkout: { identity: "different" } }));
      expect(yield* fs.exists(NodePath.join(root, "sub"))).toBe(true);
      yield* removeTree(root, {
        queue: "bulk",
        checkout: { identity: yield* checkoutDirectoryIdentity(root) },
      });
      expect(yield* fs.readDirectory(root)).toEqual([".git"]);
      expect(yield* fs.readFileString(marker)).toBe("pointer");
    }),
  );

  it.effect("drains the child before a temporary checkout scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryTree(
            fs,
            { prefix: "temporary-checkout-" },
            { queue: "bulk" },
          );
          yield* fs.makeDirectory(NodePath.join(directory, "node_modules", "package"), {
            recursive: true,
          });
          return directory;
        }),
      );
      expect(yield* fs.exists(root)).toBe(false);
    }),
  );
});
