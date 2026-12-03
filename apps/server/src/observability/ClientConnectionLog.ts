import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

import * as ServerConfig from "../config.ts";

/** A request/response call this slow reads as a hang to the user, and can outlast a client timeout. */
const SLOW_RPC_THRESHOLD_MS = 3_000;
const SLOW_RPC_THRESHOLD_NANOS = BigInt(SLOW_RPC_THRESHOLD_MS) * 1_000_000n;
const LOG_FILE = "client-connections.ndjson";
const LOG_MAX_BYTES = 512 * 1024;

const encodeLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * How a client socket ended, seen from its read side. A close code does not say
 * which side closed, and 1006 means no close frame arrived at all.
 * The close reason is client text and is never kept.
 */
export type SocketEnd =
  | { readonly endedBy: "socket-close"; readonly closeCode: number }
  | { readonly endedBy: "socket-error"; readonly error: string };

export type ClientDisconnect = {
  readonly connectionId: string;
  readonly surface?: string | undefined;
  readonly connectedMs: number;
  /** `unobserved`: the server ended the connection before its socket reported an end. */
  readonly end: SocketEnd | { readonly endedBy: "session-invalidated" | "unobserved" };
};

export type SlowRpcCall = {
  readonly connectionId: string;
  readonly method: string;
  readonly durationMs: number;
  readonly outcome: "success" | "failure" | "interrupted";
};

/**
 * Records why each client socket ended and which calls were slow, so a client that
 * "crashed" or hung can be told apart from a server stall or a dropped network.
 */
export class ClientConnectionLog extends Context.Reference<{
  readonly recordDisconnect: (record: ClientDisconnect) => Effect.Effect<void>;
  readonly recordSlowCall: (record: SlowRpcCall) => Effect.Effect<void>;
}>("t3/observability/ClientConnectionLog", {
  defaultValue: () => ({
    recordDisconnect: () => Effect.void,
    recordSlowCall: () => Effect.void,
  }),
}) {}

function socketEnd(error: Socket.SocketError): SocketEnd {
  const reason = error.reason;
  return reason._tag === "SocketCloseError"
    ? { endedBy: "socket-close", closeCode: reason.code }
    : { endedBy: "socket-error", error: reason._tag };
}

/**
 * Reports the error that ends the socket's read side, which the RPC server swallows.
 * Opening the reader fails too when the peer has already gone.
 */
export function observeSocketEnd(
  socket: Socket.Socket,
  onEnd: (end: SocketEnd) => void,
): Socket.Socket {
  const report = (error: Socket.SocketError) => Effect.sync(() => onEnd(socketEnd(error)));
  return Socket.make({
    reader: socket.reader.pipe(
      Effect.tapError(report),
      Effect.map((reader) => ({ ...reader, pull: Effect.tapError(reader.pull, report) })),
    ),
    writer: socket.writer,
  });
}

/**
 * Builds an RPC server `onRequest` hook that reports request/response calls slower
 * than {@link SLOW_RPC_THRESHOLD_MS}, timed through the response write. Streams
 * stay open by design, and notifications and discarded calls get no reply to wait
 * for, so none of them are timed.
 */
export function slowCallTimer(
  requests: ReadonlyMap<string, { readonly successSchema: Schema.Top }>,
) {
  const streamTags = new Set(
    Array.from(requests)
      .filter(([, rpc]) => RpcSchema.isStreamSchema(rpc.successSchema))
      .map(([tag]) => tag),
  );
  return (onSlowCall: (call: Omit<SlowRpcCall, "connectionId">) => Effect.Effect<void>) =>
    <X, E, R>(
      effect: Effect.Effect<X, E, R>,
      request: {
        readonly tag: string;
        readonly isNotification?: true;
        readonly discard?: true;
      },
    ) =>
      streamTags.has(request.tag) || request.isNotification || request.discard
        ? effect
        : Effect.flatMap(Clock.currentTimeNanos, (startedAt) =>
            Effect.onExit(effect, (exit) =>
              Effect.flatMap(Clock.currentTimeNanos, (endedAt) => {
                const elapsed = endedAt - startedAt;
                if (elapsed <= SLOW_RPC_THRESHOLD_NANOS) return Effect.void;
                return onSlowCall({
                  method: request.tag,
                  durationMs: Math.round(Number(elapsed) / 1e6),
                  outcome: Exit.isSuccess(exit)
                    ? "success"
                    : Cause.hasInterruptsOnly(exit.cause)
                      ? "interrupted"
                      : "failure",
                });
              }),
            ),
          );
}

export const layerWith = (filePath: string, maxBytes: number) =>
  Layer.effect(
    ClientConnectionLog,
    Effect.gen(function* () {
      const sink = yield* Effect.try({
        try: () => new RotatingFileSink({ filePath, maxBytes, maxFiles: 1, throwOnError: true }),
        catch: (cause) => new RotatingFileSinkError({ operation: "initialize", filePath, cause }),
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("client connection log unavailable", { filePath }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      // Untraced: the two named record methods below already open its span.
      const append = Effect.fnUntraced(function* (
        event: "disconnect" | "slow-call",
        record: object,
      ) {
        if (sink === undefined) return;
        const now = yield* DateTime.now;
        yield* encodeLine({ time: DateTime.formatIso(now), event, ...record }).pipe(
          Effect.flatMap((line) =>
            Effect.try({
              try: () => sink.write(`${line}\n`),
              catch: (cause) => new RotatingFileSinkError({ operation: "write", filePath, cause }),
            }),
          ),
          Effect.catch(() => Effect.logWarning("client connection log write failed", { filePath })),
        );
      });
      return ClientConnectionLog.of({
        recordDisconnect: Effect.fn("ClientConnectionLog.recordDisconnect")(function* ({
          end,
          ...record
        }: ClientDisconnect) {
          yield* append("disconnect", { ...record, ...end });
        }),
        recordSlowCall: Effect.fn("ClientConnectionLog.recordSlowCall")(function* (
          record: SlowRpcCall,
        ) {
          yield* append("slow-call", record);
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith(path.join(path.dirname(serverTracePath), LOG_FILE), LOG_MAX_BYTES);
  }),
);
