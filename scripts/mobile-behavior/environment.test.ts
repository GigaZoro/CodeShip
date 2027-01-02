import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ENVIRONMENT_DESCRIPTOR_PATH } from "@t3tools/contracts/environment";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { leaderLeavingChild, processPipe } from "@t3tools/shared/testing/leftoverChild";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient } from "effect/rpc";
import * as TestClock from "effect/testing/TestClock";

import {
  connectRpc,
  endingWithOwner,
  startServerProcess,
  waitForEnvironment,
} from "./environment.ts";

const ENVIRONMENT = new URL("./environment.ts", import.meta.url).href;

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
            env: { ...process.env, FIXTURE: "started", END: end },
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

// As `check:changed` does to a step that does not stop in time: nothing of the owner runs any more.
it.live.each([
  { environment: "a plain environment", env: {} },
  // Bash cannot hand these on as it got them, so it would not hold the group of a command given one.
  {
    environment: "exported shell settings",
    env: { SHELLOPTS: "braceexpand", BASH_COMPAT: "50", SHLVL: "none", LC_ALL: "t3_NONE.UTF-8" },
  },
])(
  "ends a fixture server with what it started when its owner is killed in $environment",
  ({ env }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const log = path.join(yield* fs.makeTempDirectoryScoped(), "server.log");
      const leftover = yield* leaderLeavingChild();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const owner = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import * as NodeServices from "@effect/platform-node/NodeServices";
          import * as Effect from "effect/Effect";
          import { startServerProcess } from ${JSON.stringify(ENVIRONMENT)};
          await Effect.runPromise(
            startServerProcess({
              args: ["-e", process.env.SERVER],
              env: process.env,
              log: process.env.LOG,
            }).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.provide(NodeServices.layer)),
          );`,
          ],
          {
            cwd: import.meta.dirname,
            env: { ...env, LOG: log, SERVER: `${leftover.source} setInterval(() => {}, 60_000);` },
            extendEnv: true,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "inherit",
          },
        ),
      );
      yield* leftover.started;

      yield* owner.kill({ killSignal: "SIGKILL" });

      yield* leftover.ended;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Windows has no process groups: the job that holds the server ends with this process.
it.effect.skipIf(isWindowsHost)("starts nothing that would outlive this process", () =>
  Effect.gen(function* () {
    const failure = yield* endingWithOwner({
      command: "node",
      args: [],
      cwd: import.meta.dirname,
      env: { PATH: "" },
    }).pipe(Effect.flip);

    expect(failure.message).toContain("Nothing would end node with this process");
  }),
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
            ...process.env,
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
    const failure = yield* startServerProcess({ args: [], env: process.env, log }).pipe(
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

/** The test clock, reporting each wait but the ping's, so a test moves time only once one began. */
const observedClock = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const waits = yield* Queue.unbounded<Duration.Duration>();
  return {
    waits,
    provide: Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) => {
        if (Duration.toSeconds(duration) < 5) Queue.offerUnsafe(waits, duration);
        return clock.sleep(duration);
      },
    }),
  };
});

it.effect(
  "a client whose socket dropped signs in again with a credential that has not run out",
  () =>
    Effect.gen(function* () {
      const signIns: Array<string | undefined> = [];
      const reconnected = yield* Deferred.make<void>();
      const origin = yield* socketServer((socket, authorization) => {
        signIns.push(authorization);
        if (signIns.length === 1) socket.terminate();
        else Deferred.doneUnsafe(reconnected, Effect.void);
      });
      const connection = yield* observedClock;

      yield* connectRpc(origin, "session-token").pipe(connection.provide);
      yield* TestClock.adjust(yield* Queue.take(connection.waits));
      yield* Deferred.await(reconnected);

      expect(signIns).toEqual(["Bearer session-token", "Bearer session-token"]);
    }).pipe(Effect.scoped),
);

const threadId = ThreadId.make("thread-1");
const commandId = CommandId.make("command-1");
type Client = Effect.Success<ReturnType<typeof connectRpc>>;
const read = {
  request: "a thread read",
  sent: { tag: "orchestration.getThreadProjection" },
  send: (client: Client) =>
    client["orchestration.getThreadProjection"]({ threadId }).pipe(Effect.flip),
  error: { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message: "answered" },
};
const command = {
  request: "a command",
  sent: { tag: "orchestration.dispatchCommand", commandId },
  send: (client: Client) =>
    client["orchestration.dispatchCommand"]({ type: "thread.archive", commandId, threadId }).pipe(
      Effect.flip,
    ),
  error: {
    _tag: "OrchestrationV2DispatchCommandError",
    commandId,
    commandType: "thread.archive",
    message: "answered",
  },
};

/** A server that gives the first request `first`, and every later one `error` as its answer. */
const answeringServer = Effect.fn(function* (
  error: object,
  first: (socket: NodeWS.WebSocket) => void,
) {
  const sent: Array<{ readonly tag: string; readonly commandId?: string }> = [];
  const origin = yield* socketServer((socket) =>
    socket.on("message", (data) => {
      const request = JSON.parse(String(data));
      if (request._tag !== "Request") return;
      sent.push({ tag: request.tag, commandId: request.payload.commandId });
      if (sent.length === 1) return first(socket);
      socket.send(
        JSON.stringify({
          _tag: "Exit",
          requestId: request.id,
          exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] },
        }),
      );
    }),
  );
  return { origin, sent };
});

it.effect.each([read, command])("$request that lost its socket is sent again unchanged", (row) =>
  Effect.gen(function* () {
    const server = yield* answeringServer(row.error, (socket) => socket.terminate());
    const connection = yield* observedClock;
    const connected = yield* Queue.unbounded<void>();
    const client = yield* connectRpc(server.origin, "session-token").pipe(
      connection.provide,
      Effect.provideService(RpcClient.ConnectionHooks, {
        onConnect: Effect.sync(() => Queue.offerUnsafe(connected, undefined)),
        onDisconnect: Effect.void,
      }),
    );
    yield* Queue.take(connected);

    const answer = yield* row.send(client).pipe(Effect.forkChild);
    yield* TestClock.adjust(yield* Queue.take(connection.waits));
    yield* Queue.take(connected);
    yield* TestClock.adjust("1 second");

    expect((yield* Fiber.join(answer)).message).toBe("answered");
    expect(server.sent).toEqual([row.sent, row.sent]);
  }).pipe(Effect.scoped),
);

it.effect("a request with an unreadable answer fails at once", () =>
  Effect.gen(function* () {
    const server = yield* answeringServer(read.error, (socket) => socket.send("{"));
    const client = yield* connectRpc(server.origin, "session-token");
    const caller = yield* observedClock;

    const outcome = yield* Effect.raceFirst(
      read.send(client).pipe(
        caller.provide,
        Effect.map(({ message }) => message),
      ),
      Queue.take(caller.waits).pipe(Effect.as("waited to send it again")),
    );

    expect(outcome).toContain("Error decoding message");
    expect(server.sent).toEqual([read.sent]);
  }).pipe(Effect.scoped),
);
