import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as RepoSlotRelease from "../peer/RepoSlotRelease.ts";
import { isNonImplementationThread } from "../peer/ThreadIntent.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Signals a slot release for every event that can free one. Without the hub nothing waits on a
 * release: admission is not wired, so nothing is capped.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const hub = yield* Effect.serviceOption(RepoSlotRelease.RepoSlotRelease);
    if (Option.isNone(hub)) return;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    // Replays what happened between this read and the subscription opening.
    const afterSequence = yield* sink.latestSequence().pipe(Effect.orDie);
    // An unreadable thread may hold a slot, so it counts as one that does.
    const holdsSlot = (threadId: ThreadId) =>
      projections.findThread(threadId).pipe(
        NodeSqliteClient.inBackground,
        Effect.map((thread) => thread === null || !isNonImplementationThread(thread)),
        Effect.orElseSucceed(() => true),
      );
    yield* forkParked(
      sink.stream({ afterSequence }).pipe(
        Stream.runForEachArray((events) =>
          Effect.gen(function* () {
            // Whether each released thread still needs its lookup: one event that needs none decides.
            const released = new Map<ThreadId, boolean>();
            for (const { event } of events) {
              const release = RepoSlotRelease.releasedThreadOf(event);
              if (release === undefined) continue;
              released.set(
                release.threadId,
                (released.get(release.threadId) ?? true) && release.needsThreadLookup,
              );
            }
            for (const [threadId, needsThreadLookup] of released) {
              if (!needsThreadLookup || (yield* holdsSlot(threadId))) {
                yield* hub.value.signal(threadId);
              }
            }
          }),
        ),
      ),
    );
  }),
);
