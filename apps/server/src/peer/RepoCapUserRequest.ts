import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RepoConcurrencyAdmission from "./RepoConcurrencyAdmission.ts";

/** Launch links followed back to a human before giving up; a real chain is a few hops. */
const MAX_LAUNCH_HOPS = 8;

type ShellOrigin = Pick<
  OrchestrationV2ThreadShell,
  "id" | "createdBy" | "lineage" | "delegatedFrom" | "linkOrigin"
>;

/** Typed by a person in a client: not a scheduled prompt, a notification, or another thread's message. */
export const isHumanWrittenMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.senderThreadId === undefined &&
  message.idleCompaction === undefined;

/**
 * Whether the caller's turn `runId` began from a person's message, in a thread no scheduled task
 * started, directly or through the threads that launched or delegated it. The server derives this
 * so no agent can claim it; any unreadable or ambiguous link answers false.
 */
export const isUserRequestedLaunch = Effect.fn("RepoCapUserRequest.isUserRequestedLaunch")(
  function* (caller: ShellOrigin, runId: RunId | null) {
    const store = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    if (Option.isNone(store) || runId === null) return false;
    const projections = store.value;
    const message = yield* projections.getRunMessage(caller.id, runId);
    if (message === undefined || !isHumanWrittenMessage(message)) return false;
    let thread: ShellOrigin = caller;
    const seen = new Set<ThreadId>();
    for (let hop = 0; hop < MAX_LAUNCH_HOPS; hop += 1) {
      if (thread.delegatedFrom !== undefined || thread.linkOrigin !== undefined) return false;
      const rootId = thread.lineage.rootThreadId;
      const root = rootId === thread.id ? thread : yield* projections.getThreadShell(rootId);
      if (root === null || seen.has(root.id)) return false;
      seen.add(root.id);
      if (root.delegatedFrom !== undefined || root.linkOrigin !== undefined) return false;
      const origin = yield* projections.getThreadOrigin(root.id);
      if (origin.startedByScheduledTask) return false;
      // An agent's thread with no launcher on record cannot be traced to a person.
      if (origin.launchedByThreadId === null) return root.createdBy === "user";
      const launcher = yield* projections.getThreadShell(origin.launchedByThreadId);
      if (launcher === null) return false;
      thread = launcher;
    }
    return false;
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Runs `use` in a repository slot. At a full cap it runs `use("user_requested")` instead when the
 * caller's turn `runId` is a person's request, and fails with the cap otherwise.
 */
export const withRepoSlotOrUserRequest = <A, E, R>(input: {
  readonly admission: Option.Option<RepoConcurrencyAdmission.RepoConcurrencyAdmission["Service"]>;
  readonly projectId: ProjectId;
  readonly requestedCount?: number;
  readonly caller: ShellOrigin | undefined;
  readonly runId: RunId | null;
  readonly use: (bypass: "user_requested" | undefined) => Effect.Effect<A, E, R>;
}) =>
  RepoConcurrencyAdmission.withRepoConcurrencySlot({
    admission: input.admission,
    projectId: input.projectId,
    ...(input.requestedCount === undefined ? {} : { requestedCount: input.requestedCount }),
    use: () => input.use(undefined),
  }).pipe(
    Effect.catchIf(RepoConcurrencyAdmission.isRepoCapacityFull, (full) =>
      input.caller === undefined
        ? Effect.fail(full)
        : isUserRequestedLaunch(input.caller, input.runId).pipe(
            Effect.flatMap((requested) =>
              requested ? input.use("user_requested") : Effect.fail(full),
            ),
          ),
    ),
  );
