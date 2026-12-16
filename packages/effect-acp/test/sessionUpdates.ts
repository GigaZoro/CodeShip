import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as AcpClient from "../src/client.ts";
import type { SessionUpdate } from "../src/compat.ts";
import {
  encodeJsonl,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResponse,
} from "../src/_internal/shared.ts";
import { makeInMemoryStdio } from "../src/_internal/stdio.ts";

const decodeInitialize = Schema.decodeEffect(
  Schema.fromJsonString(jsonRpcRequest("initialize", Schema.Unknown)),
);
const sessionUpdate = jsonRpcNotification("session/update", Schema.Unknown);

export const receiveSessionUpdates = Effect.fnUntraced(function* (
  version: 1 | 2,
  updates: ReadonlyArray<SessionUpdate>,
) {
  const { stdio, input, output } = yield* makeInMemoryStdio();
  const client = yield* AcpClient.make(stdio);
  const init = yield* client.agent.initialize({ protocolVersion: 2 }).pipe(Effect.forkChild);
  const { id } = yield* decodeInitialize(yield* Queue.take(output));
  yield* Queue.offer(
    input,
    yield* encodeJsonl(jsonRpcResponse(Schema.Unknown), {
      jsonrpc: "2.0",
      id,
      result:
        version === 1
          ? { protocolVersion: 1, agentCapabilities: {} }
          : { protocolVersion: 2, info: { name: "fixture", version: "1" }, capabilities: {} },
    }),
  );
  yield* Fiber.join(init);

  const received = yield* Queue.unbounded<SessionUpdate>();
  yield* client.handleSessionUpdate(({ update }) =>
    Queue.offer(received, update).pipe(Effect.asVoid),
  );
  return yield* Effect.forEach(updates, (update) =>
    Effect.gen(function* () {
      yield* Queue.offer(
        input,
        yield* encodeJsonl(sessionUpdate, {
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "session-1", update },
        }),
      );
      return yield* Queue.take(received);
    }),
  );
});
