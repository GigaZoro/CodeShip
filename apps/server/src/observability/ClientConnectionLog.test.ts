// @effect-diagnostics nodeBuiltinImport:off -- Reads back the real file the log layer writes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import * as ClientConnectionLog from "./ClientConnectionLog.ts";

const closedSocket = (reason: Socket.SocketError["reason"]) =>
  Socket.make({
    reader: Effect.succeed({
      pull: Effect.fail(new Socket.SocketError({ reason })),
      upgrade: () => Effect.void,
    }),
    writer: Effect.never,
  });

const endOf = (socket: Socket.Socket) =>
  Effect.gen(function* () {
    const ends: Array<ClientConnectionLog.SocketEnd> = [];
    const observed = ClientConnectionLog.observeSocketEnd(socket, (end) => ends.push(end));
    const { pull } = yield* observed.reader;
    yield* Effect.flip(pull);
    return ends;
  }).pipe(Effect.scoped);

describe("ClientConnectionLog", () => {
  it.effect("reports the close code the RPC server swallows, without the client's reason", () =>
    Effect.gen(function* () {
      const ends = yield* endOf(
        closedSocket(new Socket.SocketCloseError({ code: 4001, closeReason: "token=secret" })),
      );

      assert.deepEqual(ends, [{ endedBy: "socket-close", closeCode: 4001 }]);
    }),
  );

  it.effect("reports a read failure as a socket error, not a client close", () =>
    Effect.gen(function* () {
      const ends = yield* endOf(closedSocket(new Socket.SocketReadError({ cause: "reset" })));

      assert.deepEqual(ends, [{ endedBy: "socket-error", error: "SocketReadError" }]);
    }),
  );

  it.effect("reports a peer that was gone before the reader opened", () =>
    Effect.gen(function* () {
      const ends: Array<ClientConnectionLog.SocketEnd> = [];
      const observed = ClientConnectionLog.observeSocketEnd(
        Socket.make({
          reader: Effect.fail(
            new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) }),
          ),
          writer: Effect.never,
        }),
        (end) => ends.push(end),
      );
      yield* Effect.flip(observed.reader);

      assert.deepEqual(ends, [{ endedBy: "socket-close", closeCode: 1006 }]);
    }).pipe(Effect.scoped),
  );

  it.effect("appends one NDJSON line per disconnect and slow call", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "client-connections-"));
      const filePath = NodePath.join(dir, "client-connections.ndjson");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const calls = yield* recordSyncDiskCalls(dir);

      yield* Effect.gen(function* () {
        const log = yield* ClientConnectionLog.ClientConnectionLog;
        yield* log.recordSlowCall({
          connectionId: "c1",
          method: "orchestration.getThreadProjection",
          durationMs: 4_200,
          outcome: "success",
        });
        yield* log.recordDisconnect({
          connectionId: "c1",
          surface: "web",
          connectedMs: 61_000,
          end: { endedBy: "socket-close", closeCode: 1006 },
        });
      }).pipe(Effect.provide(ClientConnectionLog.layerWith(filePath, 64 * 1024)));

      assert.deepEqual(calls, []);
      const records = NodeFS.readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const { time: _time, ...record } = JSON.parse(line);
          return record;
        });
      assert.deepEqual(records, [
        {
          event: "slow-call",
          connectionId: "c1",
          method: "orchestration.getThreadProjection",
          durationMs: 4_200,
          outcome: "success",
        },
        {
          event: "disconnect",
          connectionId: "c1",
          surface: "web",
          connectedMs: 61_000,
          endedBy: "socket-close",
          closeCode: 1006,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports request calls over 3 s through onRequest, but not open streams", () =>
    Effect.gen(function* () {
      const group = RpcGroup.make(
        Rpc.make("quick"),
        Rpc.make("slow"),
        Rpc.make("failing"),
        Rpc.make("rounded"),
        Rpc.make("notified"),
        Rpc.make("discarded"),
        Rpc.make("watch", { stream: true }),
      );
      const calls: Array<unknown> = [];
      const onRequest = ClientConnectionLog.slowCallTimer(group.requests)((call) =>
        Effect.sync(() => void calls.push(call)),
      );
      const run = (
        tag: string,
        durationMs: number,
        options: { fail?: boolean; isNotification?: true; discard?: true } = {},
      ) => {
        const { fail, ...flags } = options;
        return onRequest(
          Effect.sleep(durationMs).pipe(Effect.andThen(fail ? Effect.fail("boom") : Effect.void)),
          { tag, ...flags },
        ).pipe(Effect.exit, Effect.forkChild);
      };

      const fibers = [
        yield* run("quick", 3_000),
        yield* run("slow", 3_001),
        yield* run("failing", 4_000, { fail: true }),
        yield* run("rounded", 3_000.1),
        yield* run("notified", 10_000, { isNotification: true }),
        yield* run("discarded", 10_000, { discard: true }),
        yield* run("watch", 60_000),
      ];
      yield* TestClock.adjust(60_000);
      yield* Fiber.joinAll(fibers);

      assert.deepEqual(calls, [
        { method: "rounded", durationMs: 3_000, outcome: "success" },
        { method: "slow", durationMs: 3_001, outcome: "success" },
        { method: "failing", durationMs: 4_000, outcome: "failure" },
      ]);
    }),
  );
});
