import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CodexRpc from "./_generated/meta.gen.ts";
import * as CodexError from "./errors.ts";
import { JsonRpcId, JsonRpcResponseEnvelope } from "./_internal/shared.ts";
const isJsonRpcId = Schema.is(JsonRpcId);
const isJsonRpcResponseEnvelope = Schema.is(JsonRpcResponseEnvelope);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);
const MAX_BUFFERED_RAW_MESSAGES = 32;
// Bound JSONL lines before joining and parsing; the LF delimiter is excluded.
const MAX_INCOMING_MESSAGE_BYTES = 128 * 1024 * 1024;
const EXIT_STATUS_GRACE = "250 millis";
// One reader serves every thread on an app-server, so a handler that holds it stalls them all.
const SLOW_NOTIFICATION_HANDLER = Duration.seconds(1);

interface RequestHandlerState {
  parked: boolean;
  answered: boolean;
  ended: boolean;
}

/** The server request whose handler the current fiber runs; see `requestHandlerWaitpoint`. */
const CurrentRequestHandler = Context.Reference<RequestHandlerState | undefined>(
  "effect-codex-app-server/protocol/CurrentRequestHandler",
  { defaultValue: () => undefined },
);

export interface CodexAppServerProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface CodexAppServerIncomingNotification {
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexAppServerIncomingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexAppServerPatchedProtocolOptions {
  readonly stdio: Stdio.Stdio;
  readonly terminationError?: Effect.Effect<CodexError.CodexAppServerError>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  // Test override; production uses MAX_INCOMING_MESSAGE_BYTES.
  readonly maxIncomingMessageBytes?: number;
  /**
   * Sends string request ids `<prefix><n>` instead of numbers. A client that takes over a running
   * app server sets it, so replies to requests its predecessor sent cannot resolve its own.
   */
  readonly requestIdPrefix?: string;
  readonly logger?: (event: CodexAppServerProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onNotification?: (
    notification: CodexAppServerIncomingNotification,
  ) => Effect.Effect<void, never>;
  readonly onRequest?: (
    request: CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly onTermination?: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
}

export interface CodexAppServerPatchedProtocol {
  readonly incomingNotifications: Stream.Stream<CodexAppServerIncomingNotification>;
  readonly incomingRequests: Stream.Stream<CodexAppServerIncomingRequest>;
  readonly request: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly notify: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respond: (
    requestId: string | number,
    result: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respondError: (
    requestId: string | number,
    error: CodexError.CodexAppServerRequestError,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  /**
   * The waitpoint of the server request the current handler serves. The handler parks once it
   * has emitted all it will; the answering side marks it answered before it answers, so the
   * handler counts as busy again until its response is queued.
   */
  readonly requestHandlerWaitpoint: Effect.Effect<CodexRequestHandlerWaitpoint>;
  /** Waits until every dispatched server-request handler is parked or has queued its response. */
  readonly awaitRequestHandlersParked: Effect.Effect<void>;
  /** Waits until everything queued so far is written to the app server's stdin. */
  readonly flushOutgoing: Effect.Effect<void>;
}

export interface CodexRequestHandlerWaitpoint {
  /** Parks the handler unless it was already answered. */
  readonly park: Effect.Effect<void>;
  /** Marks the handler answered, so it counts as busy until it ends. */
  readonly answer: Effect.Effect<void>;
}

const IDLE_WAITPOINT: CodexRequestHandlerWaitpoint = { park: Effect.void, answer: Effect.void };

interface CodexAppServerPendingRequest {
  readonly deferred: Deferred.Deferred<unknown, CodexError.CodexAppServerError>;
  readonly method: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isIncomingRequest(value: unknown): value is CodexAppServerIncomingRequest {
  if (!isObject(value) || typeof value.method !== "string") {
    return false;
  }
  return isJsonRpcId(value.id);
}

function isIncomingNotification(value: unknown): value is CodexAppServerIncomingNotification {
  return isObject(value) && typeof value.method === "string" && !("id" in value);
}

function isIncomingResponse(value: unknown): value is typeof JsonRpcResponseEnvelope.Type {
  return isJsonRpcResponseEnvelope(value);
}

const encodeJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const encodeWireMessage = (
  message: Record<string, unknown>,
): Effect.Effect<string, CodexError.CodexAppServerProtocolParseError> =>
  encodeJsonString(message).pipe(
    Effect.map((encoded) => `${encoded}\n`),
    Effect.mapError((cause) => {
      const method = typeof message.method === "string" ? message.method : undefined;
      const requestId =
        typeof message.id === "string" || typeof message.id === "number"
          ? String(message.id)
          : undefined;
      return CodexError.CodexAppServerProtocolParseError.fromSchemaError(
        "encode-wire-message",
        cause,
        {
          ...(method === undefined ? {} : { method }),
          ...(requestId === undefined ? {} : { requestId }),
        },
      );
    }),
  );

const decodeWireMessage = (
  line: string,
): Effect.Effect<unknown, CodexError.CodexAppServerProtocolParseError> =>
  decodeJsonString(line).pipe(
    Effect.mapError((cause) =>
      CodexError.CodexAppServerProtocolParseError.fromSchemaError("decode-wire-message", cause),
    ),
  );

const normalizeIncomingError = (
  error: unknown,
  operation: CodexError.CodexAppServerTransportOperation,
): CodexError.CodexAppServerError =>
  isCodexAppServerError(error)
    ? error
    : new CodexError.CodexAppServerTransportError({
        operation,
        cause: error,
      });

const toProtocolMessage = (
  requestId: string | number,
  fields: {
    readonly result?: unknown;
    readonly error?: CodexError.CodexAppServerProtocolErrorShape;
  },
): { readonly [key: string]: unknown } => ({
  id: requestId,
  ...(fields.result !== undefined ? { result: fields.result } : {}),
  ...(fields.error !== undefined ? { error: fields.error } : {}),
});

export const makeCodexAppServerPatchedProtocol = Effect.fn("makeCodexAppServerPatchedProtocol")(
  function* (
    options: CodexAppServerPatchedProtocolOptions,
  ): Effect.fn.Return<CodexAppServerPatchedProtocol, never, Scope.Scope> {
    const protocolScope = yield* Scope.Scope;
    const requestHandlerScope = yield* Scope.fork(protocolScope, "parallel");
    const outgoing = yield* Queue.unbounded<string | Deferred.Deferred<void>, Cause.Done<void>>();
    const incomingNotifications =
      yield* Queue.sliding<CodexAppServerIncomingNotification>(MAX_BUFFERED_RAW_MESSAGES);
    const incomingRequests =
      yield* Queue.sliding<CodexAppServerIncomingRequest>(MAX_BUFFERED_RAW_MESSAGES);
    const pending = yield* Ref.make(new Map<string, CodexAppServerPendingRequest>());
    const nextRequestId = yield* Ref.make(1);
    const maxIncomingMessageBytes = options.maxIncomingMessageBytes ?? MAX_INCOMING_MESSAGE_BYTES;
    const remainder: Array<string> = [];
    let remainderBytes = 0;
    const terminationHandled = yield* Ref.make(false);
    const terminationFailure = yield* Ref.make(Option.none<CodexError.CodexAppServerError>());
    const terminationSignal = yield* Deferred.make<void>();
    const activeRequestHandlers = yield* Ref.make(0);
    // Dispatched handlers neither parked nor ended; counted from the reader, so a later line's
    // effects cannot run before a handler dispatched ahead of it is counted.
    let unparkedRequestHandlers = 0;
    const handlersParkedWaiters = new Set<Deferred.Deferred<void>>();
    const changeUnparkedRequestHandlers = (delta: number) => {
      unparkedRequestHandlers += delta;
      if (unparkedRequestHandlers > 0) return;
      for (const waiter of handlersParkedWaiters) Deferred.doneUnsafe(waiter, Effect.void);
      handlersParkedWaiters.clear();
    };
    const requestHandlers = yield* FiberMap.make<string | number>().pipe(
      Scope.provide(requestHandlerScope),
    );

    const logProtocol = (event: CodexAppServerProtocolLogEvent) => {
      if (event.direction === "incoming" && !options.logIncoming) {
        return Effect.void;
      }
      if (event.direction === "outgoing" && !options.logOutgoing) {
        return Effect.void;
      }
      return (
        options.logger?.(event) ??
        Effect.logDebug("Codex App Server protocol event").pipe(Effect.annotateLogs({ event }))
      );
    };

    const failAllPending = (error: CodexError.CodexAppServerError) =>
      Ref.get(pending).pipe(
        Effect.flatMap((current) =>
          Effect.forEach([...current.values()], ({ deferred }) => Deferred.fail(deferred, error), {
            discard: true,
          }),
        ),
        Effect.andThen(Ref.set(pending, new Map())),
      );

    const closeTransport = Effect.fnUntraced(function* (error: CodexError.CodexAppServerError) {
      yield* Ref.set(terminationFailure, Option.some(error));
      yield* failAllPending(error);
      yield* Queue.end(outgoing);
      yield* Deferred.succeed(terminationSignal, undefined);
    });

    // Closing the scope interrupts the reader before it can see the process end, so callers
    // still waiting on a reply would otherwise hang. The reader may also be cut off while it
    // classifies a termination, so this keys off the recorded failure, not the handled flag.
    yield* Scope.addFinalizer(
      protocolScope,
      Effect.gen(function* () {
        yield* Ref.set(terminationHandled, true);
        const failure = yield* Ref.get(terminationFailure);
        yield* closeTransport(
          Option.getOrElse(failure, () => new CodexError.CodexAppServerTransportClosedError()),
        );
      }),
    );

    const handleTermination = (classify: () => Effect.Effect<CodexError.CodexAppServerError>) =>
      Ref.modify(terminationHandled, (handled) => {
        if (handled) {
          return [Effect.void, true] as const;
        }
        return [
          Effect.gen(function* () {
            const error = yield* classify();
            yield* closeTransport(error);
            yield* Scope.close(requestHandlerScope, Exit.void).pipe(
              Effect.forkIn(protocolScope, { startImmediately: true }),
              Effect.asVoid,
            );
            if (options.onTermination) {
              yield* options.onTermination(error);
            }
          }),
          true,
        ] as const;
      }).pipe(Effect.flatten);

    // Node ends stdout before it reports the exit of a crashed process, so wait briefly
    // for the exit status. Pipes can also close while the process keeps running, so the
    // wait must not hang pending requests.
    const exitStatusOr = (
      fallback: CodexError.CodexAppServerError,
      operation: "read-input-stream" | "write-output-stream",
    ) =>
      options.terminationError === undefined
        ? Effect.succeed(fallback)
        : options.terminationError.pipe(
            Effect.timeoutOrElse({
              duration: EXIT_STATUS_GRACE,
              orElse: () => Effect.succeed(fallback),
            }),
            // A defect here would leave termination marked handled but unfinished.
            Effect.catchDefect((cause) =>
              Effect.succeed(new CodexError.CodexAppServerTransportError({ operation, cause })),
            ),
          );

    const offerOutgoing =
      /* Every protocol write reaches this helper; request spans cover the operation. */
      Effect.fnUntraced(function* (message: Record<string, unknown>) {
        const failure = yield* Ref.get(terminationFailure);
        if (Option.isSome(failure)) return yield* failure.value;

        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
        const encoded = yield* encodeWireMessage(message);
        yield* logProtocol({
          direction: "outgoing",
          stage: "raw",
          payload: encoded,
        });
        const accepted = yield* Queue.offer(outgoing, encoded);
        if (!accepted) {
          const closed = yield* Ref.get(terminationFailure);
          return yield* Option.getOrElse(
            closed,
            () => new CodexError.CodexAppServerInputStreamEndedError({}),
          );
        }
      });

    const removePending = (requestId: string) =>
      Ref.update(pending, (current) => {
        if (!current.has(requestId)) {
          return current;
        }
        const next = new Map(current);
        next.delete(requestId);
        return next;
      });

    // Closing the scope between taking a request out of the map and answering it would leave
    // its caller waiting forever, since the close finalizer only fails requests still mapped.
    const resolvePending = (
      requestId: string,
      handler: (pendingRequest: CodexAppServerPendingRequest) => Effect.Effect<void>,
    ) =>
      Ref.modify(pending, (current) => {
        const pendingRequest = current.get(requestId);
        if (!pendingRequest) {
          return [Effect.void, current] as const;
        }
        const next = new Map(current);
        next.delete(requestId);
        return [handler(pendingRequest), next] as const;
      }).pipe(Effect.flatten, Effect.uninterruptible);

    const respond = (requestId: string | number, result: unknown) =>
      offerOutgoing(toProtocolMessage(requestId, { result }));

    const respondError = (
      requestId: string | number,
      error: CodexError.CodexAppServerRequestError,
    ) => offerOutgoing(toProtocolMessage(requestId, { error: error.toProtocolError() }));

    const handleResponse = (response: typeof JsonRpcResponseEnvelope.Type) => {
      const requestId = String(response.id);
      const protocolError = response.error;
      if (protocolError !== undefined) {
        return resolvePending(requestId, ({ deferred, method }) =>
          Deferred.fail(
            deferred,
            CodexError.CodexAppServerRequestError.fromProtocolError(
              protocolError,
              method,
              requestId,
            ),
          ),
        );
      }
      return resolvePending(requestId, ({ deferred }) =>
        Deferred.succeed(deferred, response.result),
      );
    };

    const handleRequest = (request: CodexAppServerIncomingRequest) =>
      Queue.offer(incomingRequests, request).pipe(
        Effect.flatMap(() => {
          const handler = options.onRequest;
          if (!handler) return Effect.void;

          return Ref.modify(activeRequestHandlers, (count) =>
            count >= MAX_BUFFERED_RAW_MESSAGES ? [false, count] : [true, count + 1],
          ).pipe(
            Effect.flatMap((accepted) => {
              if (!accepted) {
                return respondError(
                  request.id,
                  CodexError.CodexAppServerRequestError.overloaded(
                    "Too many Codex requests are already active.",
                  ),
                );
              }

              const state: RequestHandlerState = { parked: false, answered: false, ended: false };
              changeUnparkedRequestHandlers(1);
              return Effect.suspend(() => handler(request)).pipe(
                Effect.provideService(CurrentRequestHandler, state),
                // Adapter handlers end in Effect.orDie; Codex waits for an answer regardless.
                Effect.catchDefect(() =>
                  Effect.logError("Codex request handler failed").pipe(
                    Effect.annotateLogs({
                      method:
                        request.method in CodexRpc.SERVER_REQUEST_PARAMS
                          ? request.method
                          : "unknown",
                    }),
                    Effect.andThen(
                      Effect.fail(CodexError.CodexAppServerRequestError.internalError()),
                    ),
                  ),
                ),
                Effect.matchEffect({
                  onFailure: (error) =>
                    respondError(
                      request.id,
                      CodexError.CodexAppServerRequestError.fromAppServerError(
                        error,
                        request.method,
                      ),
                    ),
                  onSuccess: (result) => respond(request.id, result),
                }),
                Effect.ensuring(
                  Ref.update(activeRequestHandlers, (count) => Math.max(0, count - 1)),
                ),
                Effect.catch((error) =>
                  handleTermination(() => Effect.succeed(error)).pipe(
                    Effect.forkIn(protocolScope),
                    Effect.asVoid,
                  ),
                ),
                FiberMap.run(requestHandlers, request.id),
                // Observers run even for a fiber interrupted before it started.
                Effect.tap((fiber) =>
                  Effect.sync(() =>
                    fiber.addObserver(() => {
                      if (state.ended) return;
                      state.ended = true;
                      if (!state.parked) changeUnparkedRequestHandlers(-1);
                    }),
                  ),
                ),
                Effect.asVoid,
              );
            }),
          );
        }),
        Effect.asVoid,
      );

    // Codex settles requests itself when their turn ends; a handler still waiting would hold its slot.
    const releaseResolvedRequest = (notification: CodexAppServerIncomingNotification) =>
      notification.method === "serverRequest/resolved" &&
      isObject(notification.params) &&
      isJsonRpcId(notification.params.requestId)
        ? FiberMap.remove(requestHandlers, notification.params.requestId)
        : Effect.void;

    const runNotificationHandler = (notification: CodexAppServerIncomingNotification) =>
      options.onNotification
        ? Effect.timed(options.onNotification(notification)).pipe(
            Effect.flatMap(([elapsed]) =>
              Duration.isGreaterThanOrEqualTo(elapsed, SLOW_NOTIFICATION_HANDLER)
                ? Effect.logWarning("A Codex App Server notification handler held the reader").pipe(
                    Effect.annotateLogs({
                      method: notification.method,
                      elapsedMs: Duration.toMillis(elapsed),
                    }),
                  )
                : Effect.void,
            ),
          )
        : Effect.void;

    const handleNotification = (notification: CodexAppServerIncomingNotification) =>
      releaseResolvedRequest(notification).pipe(
        Effect.andThen(Queue.offer(incomingNotifications, notification)),
        Effect.andThen(runNotificationHandler(notification)),
        Effect.asVoid,
      );

    const routeMessage = Effect.fnUntraced(function* (message: unknown) {
      if (Option.isSome(yield* Ref.get(terminationFailure))) return;
      if (isIncomingRequest(message)) return yield* handleRequest(message);
      if (isIncomingNotification(message)) return yield* handleNotification(message);
      if (isIncomingResponse(message)) return yield* handleResponse(message);
      return yield* CodexError.CodexAppServerProtocolParseError.fromUnroutableMessage(message);
    });

    const handleLine = (line: string): Effect.Effect<void, CodexError.CodexAppServerError> => {
      if (line.trim().length === 0) {
        return Effect.void;
      }
      return logProtocol({
        direction: "incoming",
        stage: "raw",
        payload: line,
      }).pipe(
        Effect.flatMap(() => decodeWireMessage(line)),
        Effect.tap((decoded) =>
          logProtocol({
            direction: "incoming",
            stage: "decoded",
            payload: decoded,
          }),
        ),
        Effect.tapErrorTag("CodexAppServerProtocolParseError", (error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: {
              operation: error.operation,
              ...(error.method === undefined ? {} : { method: error.method }),
              ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
              ...(error.issueCount === undefined ? {} : { issueCount: error.issueCount }),
              ...(error.issueKinds === undefined ? {} : { issueKinds: error.issueKinds }),
              ...(error.maximumPathDepth === undefined
                ? {}
                : { maximumPathDepth: error.maximumPathDepth }),
            },
          }),
        ),
        Effect.flatMap(routeMessage),
      );
    };

    yield* options.stdio.stdin.pipe(
      Stream.interruptWhen(Deferred.await(terminationSignal)),
      Stream.decodeText(),
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          let start = 0;
          while (start < chunk.length) {
            const newline = chunk.indexOf("\n", start);
            const fragment = chunk.slice(start, newline === -1 ? chunk.length : newline);
            // decodeText holds back split UTF-8 sequences, so fragment byte sums are exact.
            remainderBytes += Buffer.byteLength(fragment, "utf8");
            if (remainderBytes > maxIncomingMessageBytes) {
              remainder.length = 0;
              return yield* new CodexError.CodexAppServerTransportError({
                operation: "read-input-stream",
                cause: new Error(`Incoming message exceeded ${maxIncomingMessageBytes} bytes.`),
              });
            }
            remainder.push(fragment);
            if (newline === -1) break;
            const line = remainder.join("").replace(/\r$/, "");
            remainder.length = 0;
            remainderBytes = 0;
            yield* handleLine(line);
            start = newline + 1;
          }
        }),
      ),
      Effect.matchEffect({
        onFailure: (error) =>
          handleTermination(() =>
            Effect.succeed(normalizeIncomingError(error, "read-input-stream")),
          ),
        onSuccess: () =>
          Effect.sync(() => {
            const line = remainder.join("");
            remainder.length = 0;
            return line;
          }).pipe(
            Effect.flatMap(handleLine),
            Effect.matchEffect({
              onFailure: (error) => handleTermination(() => Effect.succeed(error)),
              onSuccess: () =>
                handleTermination(() =>
                  exitStatusOr(
                    new CodexError.CodexAppServerInputStreamEndedError({}),
                    "read-input-stream",
                  ),
                ),
            }),
          ),
      }),
      Effect.catchCause((cause) =>
        handleTermination(() =>
          Effect.succeed(
            new CodexError.CodexAppServerTransportError({
              operation: "read-input-stream",
              cause: Cause.squash(cause),
            }),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    // One item per pull, so a flush marker is taken only after every line before it is written.
    yield* Stream.fromQueue(outgoing).pipe(
      Stream.rechunk(1),
      Stream.filterMapEffect((item) =>
        typeof item === "string"
          ? Effect.succeed(Result.succeed(item))
          : Deferred.succeed(item, undefined).pipe(Effect.as(Result.fail(item))),
      ),
      Stream.run(options.stdio.stdout()),
      Effect.catchCause((cause) =>
        handleTermination(() =>
          // Writing to a process that already exited fails with EPIPE; report the exit.
          exitStatusOr(
            new CodexError.CodexAppServerTransportError({
              operation: "write-output-stream",
              cause: Cause.squash(cause),
            }),
            "write-output-stream",
          ),
        ),
      ),
      Effect.forkScoped,
    );

    const request = Effect.fn("CodexAppServerProtocol.request")(function* (
      method: string,
      payload?: unknown,
    ) {
      const sequence = yield* Ref.modify(
        nextRequestId,
        (current) => [current, current + 1] as const,
      );
      const requestId =
        options.requestIdPrefix === undefined ? sequence : `${options.requestIdPrefix}${sequence}`;
      const attributes = {
        "rpc.system": "jsonrpc",
        "rpc.method": method,
        "rpc.request_id": requestId,
      };
      yield* Effect.annotateCurrentSpan(attributes);
      const deferred = yield* Deferred.make<unknown, CodexError.CodexAppServerError>();
      return yield* Effect.acquireUseRelease(
        Ref.update(pending, (current) =>
          new Map(current).set(String(requestId), { deferred, method }),
        ),
        () =>
          Effect.gen(function* () {
            yield* offerOutgoing({
              id: requestId,
              method,
              ...(payload !== undefined ? { params: payload } : {}),
            }).pipe(Effect.withSpan("CodexAppServerProtocol.request.enqueue", { attributes }));
            // Includes queue/stdin delivery, Codex work and response routing, not just T3 CPU.
            return yield* Deferred.await(deferred).pipe(
              Effect.withSpan("CodexAppServerProtocol.request.awaitResponse", { attributes }),
            );
          }),
        () => removePending(String(requestId)),
      );
    });

    const notify = (method: string, payload?: unknown) =>
      offerOutgoing({
        method,
        ...(payload !== undefined ? { params: payload } : {}),
      });

    const requestHandlerWaitpoint = Effect.gen(function* () {
      const state = yield* CurrentRequestHandler;
      if (state === undefined) return IDLE_WAITPOINT;
      const waitpoint: CodexRequestHandlerWaitpoint = {
        park: Effect.sync(() => {
          if (state.parked || state.answered || state.ended) return;
          state.parked = true;
          changeUnparkedRequestHandlers(-1);
        }),
        answer: Effect.sync(() => {
          state.answered = true;
          if (!state.parked || state.ended) return;
          state.parked = false;
          changeUnparkedRequestHandlers(1);
        }),
      };
      return waitpoint;
    });

    const awaitRequestHandlersParked = Effect.suspend(() => {
      if (unparkedRequestHandlers <= 0) return Effect.void;
      const parked = Deferred.makeUnsafe<void>();
      handlersParkedWaiters.add(parked);
      return Deferred.await(parked).pipe(Effect.raceFirst(Deferred.await(terminationSignal)));
    });

    const flushOutgoing = Effect.gen(function* () {
      const flushed = yield* Deferred.make<void>();
      const accepted = yield* Queue.offer(outgoing, flushed);
      if (!accepted) return;
      yield* Deferred.await(flushed).pipe(Effect.raceFirst(Deferred.await(terminationSignal)));
    });

    return {
      incomingNotifications: Stream.fromQueue(incomingNotifications),
      incomingRequests: Stream.fromQueue(incomingRequests),
      request,
      notify,
      respond,
      respondError,
      requestHandlerWaitpoint,
      awaitRequestHandlersParked,
      flushOutgoing,
    } satisfies CodexAppServerPatchedProtocol;
  },
);
