import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { RepoCapBypass, RepoCapExemption } from "@t3tools/contracts/repoCap";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { typedByPersonInClient } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as RepoConcurrencyAdmission from "./RepoConcurrencyAdmission.ts";

/** Launch links followed back to a human before giving up; a real chain is a few hops. */
const MAX_LAUNCH_HOPS = 8;

type ShellOrigin = Pick<
  OrchestrationV2ThreadShell,
  "id" | "createdBy" | "lineage" | "delegatedFrom" | "linkOrigin"
>;

/**
 * Typed by a person in a client: not a scheduled prompt, a notification, a delegate's result, or
 * another thread's message. An agent's edit of a queued message makes it the agent's.
 */
const isHumanWrittenMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  typedByPersonInClient(message) &&
  !message.id.startsWith("scheduled-task-message:") &&
  message.notification === undefined &&
  message.senderThreadId === undefined &&
  message.delegatedCompletion === undefined &&
  message.workflowScript !== true &&
  message.idleCompaction === undefined;

/**
 * Whether the caller's turn `runId` began from a person's message and took in no other kind and no
 * agent's answer to its questions, in a thread no scheduled task started, directly or through the
 * threads that launched or delegated it.
 * The server derives this so no agent can claim it; any unreadable or ambiguous link answers false.
 */
export const isUserRequestedLaunch = Effect.fn("RepoCapUserRequest.isUserRequestedLaunch")(
  function* (
    store: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>,
    caller: ShellOrigin,
    runId: RunId | null,
  ) {
    if (Option.isNone(store) || runId === null) return false;
    const projections = store.value;
    // Another thread can steer a message into a person's running turn, so every one must be theirs.
    const messages = yield* projections.getRunUserMessages(caller.id, runId);
    if (messages.length === 0 || !messages.every(isHumanWrittenMessage)) return false;
    if (yield* projections.runHasAgentAnswer(caller.id, runId)) return false;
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
 * At a full cap or short of memory, a person's request starts and an agent's first run can wait.
 * A blocker start uses up the caller's own reservation in the project.
 */
export const withRepoSlotOrUserRequest = Effect.fn("RepoCapUserRequest.withRepoSlotOrUserRequest")(
  function* <A, E, R>(
    input: {
      readonly admission: Option.Option<
        RepoConcurrencyAdmission.RepoConcurrencyAdmission["Service"]
      >;
      readonly projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
      readonly projectId: ProjectId;
      readonly requestedCount?: number;
      readonly delegatingThreadId?: ThreadId;
      /** The chat that becomes implementation work, admitted where it is counted. */
      readonly wakeThreadId?: ThreadId;
      /** The woken chat leaves a passive intent, so it takes a slot it does not hold yet. */
      readonly wakeLeavesPassiveIntent?: boolean;
      /** The checkout the new work runs in, when it is not its project's root. */
      readonly checkoutPath?: string | null;
      readonly createsWorktree?: boolean;
      readonly needsRepoSlot?: boolean;
      readonly capExemption?: RepoCapExemption | undefined;
      /** The start waits for memory in a queue of its own, so a shortage does not refuse it. */
      readonly waitsForMemory?: boolean;
      readonly caller: ShellOrigin | undefined;
      readonly runId: RunId | null;
      readonly hold?: (reason: string) => Effect.Effect<A, E, R>;
      readonly use: (
        bypass: RepoCapBypass | undefined,
        decision?: RepoConcurrencyAdmission.RepoConcurrencyDecision,
      ) => Effect.Effect<A, E, R>;
    } & RepoConcurrencyAdmission.RepoConcurrencyPriorityFields,
  ): Effect.fn.Return<A, E | OrchestratorMcpFailure, R> {
    const bypass = input.needsRepoSlot === false ? undefined : input.capExemption;
    if (Option.isNone(input.admission)) return yield* input.use(bypass);
    const admission = input.admission.value;
    const priorityFields: RepoConcurrencyAdmission.RepoConcurrencyPriorityFields =
      input.priority === "blocker"
        ? { priority: "blocker", scopeKey: input.scopeKey }
        : input.scopeKey === undefined
          ? {}
          : { scopeKey: input.scopeKey };
    const requester = {
      ...(input.caller === undefined ? {} : { requesterThreadId: input.caller.id }),
      ...priorityFields,
    };
    if (input.needsRepoSlot === false) {
      if (!input.createsWorktree) return yield* input.use(undefined);
      return yield* HostResources.withNewWorkspaceDiskReservation(
        Effect.gen(function* () {
          const refusal = yield* admission.checkDisk({
            projectId: input.projectId,
            createsWorktree: true,
          });
          if (refusal) return yield* RepoConcurrencyAdmission.formatRepoConcurrencyFailure(refusal);
          return yield* input.use(undefined);
        }),
      );
    }
    const withExemption = (reason: RepoCapBypass) =>
      RepoConcurrencyAdmission.withRepoConcurrencySlot({
        admission: input.admission,
        projectId: input.projectId,
        ...(input.requestedCount === undefined ? {} : { requestedCount: input.requestedCount }),
        ...(input.createsWorktree ? { createsWorktree: true } : {}),
        exempt: true,
        ...requester,
        use: () => input.use(reason),
      });
    if (bypass !== undefined) return yield* withExemption(bypass);
    // Check user-requested status before a blocker refusal can persist a phantom reservation.
    const precheckedUserRequested =
      input.priority === "blocker" && input.caller !== undefined
        ? yield* isUserRequestedLaunch(input.projections, input.caller, input.runId)
        : undefined;
    const reserved = yield* admission.withReservation(
      {
        projectId: input.projectId,
        ...(input.requestedCount === undefined ? {} : { requestedCount: input.requestedCount }),
        ...(input.delegatingThreadId === undefined
          ? {}
          : { delegatingThreadId: input.delegatingThreadId }),
        ...(input.wakeThreadId === undefined ? {} : { wakeThreadId: input.wakeThreadId }),
        ...(input.wakeLeavesPassiveIntent === true ? { wakeLeavesPassiveIntent: true } : {}),
        ...(input.checkoutPath == null ? {} : { checkoutPath: input.checkoutPath }),
        ...(input.createsWorktree ? { createsWorktree: true } : {}),
        ...(input.waitsForMemory === true ? { waitsForMemory: true } : {}),
        ...requester,
        ...(precheckedUserRequested === true ? { reserveOnRefusal: false } : {}),
      },
      (decision) => input.use(undefined, decision),
    );
    if (reserved.admitted) return reserved.value;
    const full = RepoConcurrencyAdmission.formatRepoConcurrencyFailure(reserved.decision, {
      canHoldPlace: input.caller !== undefined && input.wakeThreadId === undefined,
    });
    if (full.code !== "repo_capacity_full" && full.code !== "memory_short") return yield* full;
    const requested =
      precheckedUserRequested ??
      (input.caller !== undefined &&
        (yield* isUserRequestedLaunch(input.projections, input.caller, input.runId)));
    if (requested) return yield* withExemption("user_requested");
    // A blocker has its own reservation and wake. Enqueuing a second start would compete with it.
    // Short memory takes no reservation, so there the queue is the only thing that starts it.
    if (
      input.hold === undefined ||
      (input.priority === "blocker" && full.code !== "memory_short") ||
      !RepoConcurrencyAdmission.holdsAgentStartAtCap(reserved.decision)
    )
      return yield* full;
    return yield* input.hold(
      RepoConcurrencyAdmission.formatRepoCapHeldStartReason(reserved.decision),
    );
  },
);
