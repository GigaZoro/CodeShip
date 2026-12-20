import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WorktreeQueueError, type WorktreeQueuePage } from "@t3tools/contracts/settings";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { threadCommand } from "./thread.ts";
import * as WorktreeQueue from "./worktreeQueue.ts";

const sessions = vi.hoisted(() => ({ scopes: [] as Array<ReadonlyArray<string>>, revoked: 0 }));
vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueSession: (input) =>
        Effect.map(DateTime.now, (expiresAt) => {
          const scopes = input?.scopes ?? [];
          sessions.scopes.push(scopes);
          return {
            sessionId: AuthSessionId.make("queue-session"),
            token: "test-bearer",
            method: "bearer-access-token" as const,
            subject: "cli",
            client: { deviceType: "bot" as const },
            expiresAt,
            scopes,
          };
        }),
      revokeSession: () =>
        Effect.sync(() => {
          sessions.revoked++;
          return true;
        }),
    }),
  };
});

const threadId = ThreadId.make("thread-1");
const generation = "a".repeat(64);
const page: WorktreeQueuePage = {
  entries: [
    {
      threadId,
      projectId: ProjectId.make("project"),
      project: "Project",
      title: "Repair checkout",
      branch: "feature",
      generation,
      head: "b".repeat(40),
      lastActivity: "2026-12-20T00:00:00Z",
      state: "saved",
      action: "resume",
      hold: null,
      hasBackup: true,
    },
  ],
  next: "thread-2",
};

const fixture = Effect.fn("cli.worktreeQueue.fixture")(function* (online = true) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-queue-" });
  if (online) {
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3773,
      }),
    });
  }
  return (...args: ReadonlyArray<string>) =>
    Command.runWith(threadCommand, { version: "0.0.0" })([
      "worktree-queue",
      ...args,
      "--base-dir",
      baseDir,
    ]);
});

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);

it.layer(services)("worktree queue CLI", (it) => {
  it.effect("shows the full generation and cursor and forwards list filters", () =>
    Effect.gen(function* () {
      const run = yield* fixture();
      using request = vi.spyOn(WorktreeQueue, "request").mockReturnValue(Effect.succeed(page));
      yield* run("list", "--search", "feat", "--after", "thread-0");
      assert.deepStrictEqual(request.mock.calls, [
        ["http://127.0.0.1:3773", { search: "feat", after: "thread-0" }],
      ]);
      const output = (yield* TestConsole.logLines).join("\n");
      for (const value of [threadId, generation, "feature", "resume", "thread-2"])
        assert.include(output, value);
      yield* run("list", "--json");
      assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), page);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["unload", "cancel", "resume"] as const)(
    "requires the inspected generation for %s",
    (action) =>
      Effect.gen(function* () {
        const run = yield* fixture();
        using request = vi.spyOn(WorktreeQueue, "request").mockReturnValue(
          Effect.succeed({
            action,
            threadId,
            generation,
            accepted: true,
          }),
        );
        yield* run(action, threadId).pipe(Effect.flip);
        yield* run(action, threadId, "--generation", "bad").pipe(Effect.flip);
        assert.equal(request.mock.calls.length, 0);
        yield* run(action, threadId, "--generation", generation, "--json");
        assert.deepStrictEqual(request.mock.calls, [
          ["http://127.0.0.1:3773", { action, threadId, generation }],
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "requests only the RPC scopes and revokes each session when ticket issuance fails",
    () =>
      Effect.gen(function* () {
        const run = yield* fixture();
        const tickets: Array<string> = [];
        const denied: typeof globalThis.fetch = (input) => {
          tickets.push(input instanceof Request ? input.url : String(input));
          return Promise.resolve(new Response("unavailable", { status: 503 }));
        };
        for (const args of [["list"], ["cancel", threadId, "--generation", generation]]) {
          const result = yield* run(...args).pipe(
            Effect.provideService(FetchHttpClient.Fetch, denied),
            Effect.flip,
          );
          assert.equal(result._tag, "ThreadUsageError");
        }
        assert.deepStrictEqual(
          tickets,
          Array(2).fill("http://127.0.0.1:3773/api/auth/websocket-ticket"),
        );
        assert.deepStrictEqual(sessions.scopes, [
          ["orchestration:read"],
          ["source-control:write", "orchestration:read", "orchestration:operate", "settings:write"],
        ]);
        assert.equal(sessions.revoked, 2);
        assert.notInclude((yield* TestConsole.errorLines).join("\n"), "test-bearer");
      }).pipe(Effect.scoped),
  );

  it.effect("does not repeat a rejected change or mutate an offline checkout", () =>
    Effect.gen(function* () {
      using request = vi
        .spyOn(WorktreeQueue, "request")
        .mockReturnValue(
          Effect.fail(
            new WorktreeQueueError({ message: "The checkout changed. Refresh the queue." }),
          ),
        );
      const offline = yield* fixture(false);
      const args = ["unload", threadId, "--generation", generation];
      const unavailable = yield* offline(...args).pipe(Effect.flip);
      assert.equal(unavailable._tag, "ThreadServerNotRunningError");
      assert.equal(request.mock.calls.length, 0);
      const run = yield* fixture();
      const stale = yield* run(...args).pipe(Effect.flip);
      assert.include(stale.message, "Refresh the queue.");
      assert.equal(request.mock.calls.length, 1);
    }).pipe(Effect.scoped),
  );
});
