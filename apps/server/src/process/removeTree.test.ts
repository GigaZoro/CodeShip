// @effect-diagnostics nodeBuiltinImport:off -- Exercise real junctions and the child process lifetime.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as FileSystem from "effect/FileSystem";
import { makeFixtureDirectory } from "../testUtils/fixtureDirectory.ts";
import { checkoutDirectoryIdentity } from "../vcs/worktreeRemoval.ts";
import { removeTree, temporaryTree } from "./removeTree.ts";

vi.mock("node:child_process", { spy: true });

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
      const deletion = yield* withWorkspaceLease(root, removeTree(root)).pipe(Effect.forkChild);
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

  it.effect("removes archives and nested links as leaves, including a link at the root", () =>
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
      yield* removeTree(tree);
      expect(yield* fs.exists(tree)).toBe(false);
      yield* link(tree);
      yield* removeTree(tree);
      expect(yield* fs.exists(tree)).toBe(false);
      expect(yield* fs.readFileString(sentinel)).toBe("safe");
      yield* removeTree(tree, { force: true });
      expect((yield* Effect.flip(removeTree(tree))).reason._tag).toBe("NotFound");
    }),
  );

  it.effect("keeps the original checkout pointer until the caller verifies removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* makeFixtureDirectory();
      const marker = NodePath.join(root, ".git");
      yield* fs.writeFileString(marker, "pointer");
      yield* fs.makeDirectory(NodePath.join(root, "sub", ".git"), { recursive: true });
      yield* Effect.flip(removeTree(root, { checkout: { identity: "different" } }));
      expect(yield* fs.exists(NodePath.join(root, "sub"))).toBe(true);
      yield* removeTree(root, { checkout: { identity: yield* checkoutDirectoryIdentity(root) } });
      expect(yield* fs.readDirectory(root)).toEqual([".git"]);
      expect(yield* fs.readFileString(marker)).toBe("pointer");
    }),
  );

  it.effect("drains the child before a temporary checkout scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* temporaryTree(fs, { prefix: "temporary-checkout-" });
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
