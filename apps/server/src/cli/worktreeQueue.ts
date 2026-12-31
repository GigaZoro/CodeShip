import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import type { WorktreeQueueAction, WorktreeQueueQuery } from "@t3tools/contracts/settings";
import { WS_METHODS } from "@t3tools/contracts/wsMethods";
import * as Effect from "effect/Effect";

import * as RunningServer from "./runningServer.ts";

export const request = Effect.fn("cli.worktreeQueue.request")(function* (
  origin: string,
  input: WorktreeQueueAction | WorktreeQueueQuery,
) {
  const method =
    "action" in input ? WS_METHODS.serverWorktreeQueueAction : WS_METHODS.serverWorktreeQueue;
  const client = yield* RunningServer.serverClient(origin, clientRpcRequiredScopes(method, input));
  const rpc = yield* RunningServer.rpcClient(client, origin);
  if ("action" in input) {
    yield* rpc[WS_METHODS.serverWorktreeQueueAction](input);
    return { ...input, accepted: true } as const;
  }
  return yield* rpc[WS_METHODS.serverWorktreeQueue](input);
});
