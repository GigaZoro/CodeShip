import {
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

export interface ProviderContinuationRequest {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  /** The originating app run, when the provider can identify it. */
  readonly demandSourceRunId?: RunId;
  /** The session whose CLI started a buffered wake; a refused wake ends only that session. */
  readonly providerSessionId?: ProviderSessionId;
  readonly driver: ProviderDriverKind;
  /**
   * How many events the session had emitted when it asked. The dispatch first waits until they
   * are stored, so the run it starts follows what led to it, such as a subagent's end.
   */
  readonly emittedEvents?: {
    readonly providerSessionId: ProviderSessionId;
    /** The emitting runtime's `emitterId`; the count means nothing to another runtime. */
    readonly emitterId: string;
    readonly count: number;
  };
  readonly detail: string | null;
  readonly notification?: OrchestrationV2Notification;
  readonly delegatedCompletion?: {
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly messageId: MessageId;
  };
  /** Asks in case a wake lost its retry: dropped while a refusal of it waits to be tried again. */
  readonly recheck?: boolean;
  /** adapter_buffered (default) ingests existing CLI output; message_text delivers app-owned wake text. */
  readonly delivery?: "adapter_buffered" | "message_text";
  readonly messageId?: MessageId;
  readonly dispatchIfCurrent?: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly clearIfCurrent?: () => Effect.Effect<void>;
  /** Called when the run this request dispatched ends without starting, such as a cancelled queued run. */
  readonly onRunEndedWithoutStarting?: () => Effect.Effect<void>;
}

/** The default drops requests; share the live layer with the worker that drains them. */
export class ProviderContinuationRequests extends Context.Reference<{
  readonly offer: (request: ProviderContinuationRequest) => Effect.Effect<void>;
  readonly take: Effect.Effect<ProviderContinuationRequest>;
}>("@t3tools/provider-core/server/ProviderContinuationRequests", {
  defaultValue: () => ({ offer: () => Effect.void, take: Effect.never }),
}) {}

export const layer = Layer.effect(
  ProviderContinuationRequests,
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ProviderContinuationRequest>();
    return {
      offer: Effect.fn("ProviderContinuationRequests.offer")(function (
        request: ProviderContinuationRequest,
      ) {
        return Queue.offer(queue, request).pipe(Effect.asVoid);
      }),
      take: Queue.take(queue),
    };
  }),
);
