import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ENVIRONMENT_DESCRIPTOR_PATH } from "@t3tools/contracts/environment";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { leaderLeavingChild, processPipe } from "@t3tools/shared/testing/leftoverChild";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { connectRpc, startServerProcess, waitForEnvironment } from "./environment.ts";

const ready = {
  environmentId: "fixture",
  label: "Fixture",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: { repositoryIdentity: false },
};

const probe = (reply: (attempt: number) => Response | "offline") => {
  let attempts = 0;
  const client = HttpClient.make((request, url) => {
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe(ENVIRONMENT_DESCRIPTOR_PATH);
    expect(request.headers.authorization).toBeUndefined();
    const response = reply(++attempts);
    return response === "offline"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return {
    attempts: () => attempts,
    result: waitForEnvironment("http://127.0.0.1:1234").pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    ),
  };
};

it.effect("waits for the public descriptor through startup before issuing a session", () =>
  Effect.gen(function* () {
    const check = probe((n) => {
      if (n === 1) return "offline";
      if (n === 2) return Response.json({ status: "starting" }, { status: 503 });
      return Response.json(ready);
    });
    const fiber = yield* check.result.pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(fiber)).toEqual(ready);
    expect(check.attempts()).toBe(3);
  }),
);

it.effect("rejects other statuses and invalid descriptors without retrying", () =>
  Effect.gen(function* () {
    for (const status of [401, 500, 200]) {
      const check = probe(() => Response.json({}, { status }));
      const fiber = yield* check.result.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(fiber);
      expect(check.attempts()).toBe(1);
    }
  }),
);

it.effect("stops waiting for an unavailable fixture after one minute", () =>
  Effect.gen(function* () {
    const check = probe(() => new Response(null, { status: 503 }));
    const fiber = yield* check.result.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("1 minute");
    expect((yield* Fiber.join(fiber))._tag).toBe("EnvironmentError");
    expect(check.attempts()).toBeGreaterThan(1);
  }),
);

it.live.each([
  { server: "still runs", endsByItself: false },
  { server: "ended by itself", endsByItself: true },
])(
  "ends what a fixture server that $server left running and keeps its output",
  ({ endsByItself }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const log = path.join(directory, "server.log");
      const end = path.join(directory, "end");
      const leftover = yield* leaderLeavingChild();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let server: ChildProcessSpawner.ChildProcessHandle | undefined;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* startServerProcess({
            args: [
              "-e",
              `console.log(process.env.FIXTURE); console.error("warned"); ${leftover.source}
              setInterval(() => require("node:fs").existsSync(process.env.END) && process.exit(), 20);`,
            ],
            env: { FIXTURE: "started", END: end },
            log,
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) =>
                spawner
                  .spawn(command)
                  .pipe(Effect.tap((child) => Effect.sync(() => (server = child)))),
              ),
            ),
          );
          // Windows ends the server's job with the server, so the child has to connect first.
          yield* leftover.started;
          if (endsByItself) {
            yield* fs.writeFileString(end, "");
            expect(yield* server!.exitCode).toBe(0);
          }
        }),
      );

      yield* leftover.ended;
      const lines = (yield* fs.readFileString(log)).split("\n").filter((line) => line !== "");
      expect(lines.toSorted()).toEqual(["started", "warned"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Windows ends a process without telling it.
it.live.skipIf(isWindowsHost)("keeps what a process the server left running writes last", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), "server.log");
    const leftover = yield* processPipe;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* startServerProcess({
          args: [
            "-e",
            'require("node:child_process").spawn(process.execPath, ["-e", process.env.LEFTOVER], { stdio: "inherit" }).unref();',
          ],
          env: {
            LEFTOVER: `process.on("SIGTERM", () => process.stdout.write("stopped", () => process.exit()));
              const pipe = require("node:net").connect(process.env.PIPE, () => pipe.write(String(process.pid)));`,
            PIPE: leftover.path,
          },
          log,
        });
        yield* leftover.started;
      }),
    );

    expect(yield* fs.readFileString(log)).toBe("stopped");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not start a fixture server without its log", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), "missing", "server.log");
    const failure = yield* startServerProcess({ args: [], env: {}, log }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("the server started")),
      ),
      Effect.flip,
    );
    expect(failure._tag).toBe("EnvironmentError");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A loopback WebSocket server for a client under test. Returns its origin. */
const socketServer = Effect.fn(function* (
  onConnection: (socket: NodeWS.WebSocket, authorization: string | undefined) => void,
) {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 })),
    (running) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of running.clients) client.terminate();
            running.close(() => resolve());
          }),
      ),
  );
  server.on("connection", (socket, request) => onConnection(socket, request.headers.authorization));
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve) =>
        server.address() ? resolve() : server.once("listening", resolve),
      ),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
});

it.live("a client whose socket dropped signs in again with a credential that has not run out", () =>
  Effect.gen(function* () {
    const signIns: Array<string | undefined> = [];
    const reconnected = yield* Deferred.make<void>();
    const origin = yield* socketServer((socket, authorization) => {
      signIns.push(authorization);
      if (signIns.length === 1) socket.terminate();
      else Deferred.doneUnsafe(reconnected, Effect.void);
    });

    yield* connectRpc(origin, "session-token");
    yield* Deferred.await(reconnected);

    expect(signIns).toEqual(["Bearer session-token", "Bearer session-token"]);
  }).pipe(Effect.scoped),
);

it.live("a request that lost its socket is sent again, a command with the same id", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-1");
    const commandId = CommandId.make("command-1");
    const sent: Array<{ readonly tag: string; readonly commandId?: string }> = [];
    const origin = yield* socketServer((socket) =>
      socket.on("message", (data) => {
        const request = JSON.parse(String(data));
        if (request._tag !== "Request") return;
        const again = sent.some(({ tag }) => tag === request.tag);
        sent.push({ tag: request.tag, commandId: request.payload.commandId });
        if (!again) return socket.terminate();
        const error =
          request.tag === "orchestration.dispatchCommand"
            ? {
                _tag: "OrchestrationV2DispatchCommandError",
                commandId,
                commandType: "thread.archive",
                message: "answered",
              }
            : { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message: "answered" };
        socket.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] },
          }),
        );
      }),
    );
    const client = yield* connectRpc(origin, "session-token");

    const read = yield* Effect.flip(client["orchestration.getThreadProjection"]({ threadId }));
    const command = yield* Effect.flip(
      client["orchestration.dispatchCommand"]({ type: "thread.archive", commandId, threadId }),
    );

    expect([read.message, command.message]).toEqual(["answered", "answered"]);
    expect(sent).toEqual([
      { tag: "orchestration.getThreadProjection" },
      { tag: "orchestration.getThreadProjection" },
      { tag: "orchestration.dispatchCommand", commandId },
      { tag: "orchestration.dispatchCommand", commandId },
    ]);
  }).pipe(Effect.scoped),
);
