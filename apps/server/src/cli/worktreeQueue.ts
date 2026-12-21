import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type { WorktreeQueueAction, WorktreeQueueQuery } from "@t3tools/contracts/settings";
import { WS_METHODS } from "@t3tools/contracts/wsMethods";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import * as RunningServer from "./runningServer.ts";

// MCP sessions cannot open RPC sockets. Issue a scoped CLI session and put only its
// single-use ticket in the URL. A lost reply must never replay a checkout mutation.
export const request = Effect.fn("cli.worktreeQueue.request")(function* (
  origin: string,
  input: WorktreeQueueAction | WorktreeQueueQuery,
) {
  const method =
    "action" in input ? WS_METHODS.serverWorktreeQueueAction : WS_METHODS.serverWorktreeQueue;
  const client = yield* RunningServer.serverClient(origin, clientRpcRequiredScopes(method, input));
  const ticket = yield* client.auth.webSocketTicket({ headers: {} });
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, ORCHESTRATION_PROTOCOL_VERSION_TEXT);
  url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
  const protocol = RpcClient.layerProtocolSocket({ retryPolicy: Schedule.recurs(0) }).pipe(
    Layer.provide(
      Socket.layerWebSocket(url.href, { openTimeout: "10 seconds" }).pipe(
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
      ),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
  return yield* Effect.gen(function* () {
    const rpc = yield* RpcClient.make(WsRpcGroup);
    if ("action" in input) {
      yield* rpc[WS_METHODS.serverWorktreeQueueAction](input);
      return { ...input, accepted: true } as const;
    }
    return yield* rpc[WS_METHODS.serverWorktreeQueue](input);
  }).pipe(Effect.provide(protocol));
});
