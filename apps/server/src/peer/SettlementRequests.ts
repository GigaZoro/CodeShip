import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  isLiveSubagentShell,
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type SettlementDecision,
  type SettlementProposal,
  SettlementRequestError,
} from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { callerLinkOrigin } from "../mcp/linkOrigin.ts";
import { assertTargetWithinLimits, type Caller } from "../mcp/threadAccess.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { PeerLinks } from "./PeerLinks.ts";

type Status = "pending" | "denied" | "approved" | "processing" | "stale";
type EntryKey = {
  readonly linkSessionId: string;
  readonly requestNamespace: string;
  readonly callerId: ThreadId | undefined;
  readonly threadId: ThreadId;
};
type Entry = {
  proposal: SettlementProposal;
  targetSnapshot: string;
  limits: Caller["limits"];
  callerThread: Caller["scope"]["thread"];
  status: Status;
  key: EntryKey;
};

const MAX_ENTRIES = 256;
const MAX_PENDING_PER_LINK = 10;
const REQUEST_TTL_MS = 10 * 60_000;

const sameKey = (a: EntryKey, b: EntryKey) =>
  a.linkSessionId === b.linkSessionId &&
  a.requestNamespace === b.requestNamespace &&
  a.callerId === b.callerId &&
  a.threadId === b.threadId;
const sameLimits = (a: Caller["limits"], b: Caller["limits"]) =>
  a.runtimeMode === b.runtimeMode && a.interactionMode === b.interactionMode;
const requestError = (message: string) => new SettlementRequestError({ message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const eligibleTarget = (shell: OrchestrationV2ThreadShell) =>
  shell.archivedAt === null &&
  shell.deletedAt === null &&
  shell.activeRunId === null &&
  !isLiveSubagentShell(shell) &&
  !shell.queueHeld &&
  !shell.readOnlyGuestShare &&
  !shell.hasActionableProposedPlan &&
  !shell.pendingGuestMessageCount &&
  !shell.delegatedFrom &&
  isListedThreadLineage(shell.lineage) &&
  shell.settledAt === null &&
  shell.settledOverride !== "settled";
// What the reviewer approved: identity, ownership, access and activity. Visits, pins, order and
// folders change when the reviewer opens the chat to check it, so they must not stale the request.
const materialTarget = (shell: OrchestrationV2ThreadShell) =>
  JSON.stringify([
    shell.id,
    shell.projectId,
    shell.title,
    shell.lineage,
    shell.linkOrigin,
    shell.delegatedFrom,
    shell.runtimeMode,
    shell.interactionMode,
    shell.branch,
    shell.worktreePath,
    shell.latestRunId,
    shell.activeRunId,
    shell.status,
    shell.queueHeld,
    shell.pendingRuntimeRequest,
    shell.pendingGuestMessageCount,
    shell.pendingBackgroundTasks,
    shell.readOnlyGuestShare,
    shell.hasActionableProposedPlan,
    shell.latestUserMessageAt,
    shell.itemCount,
    shell.archivedAt,
    shell.deletedAt,
    shell.settledAt,
    shell.settledOverride,
  ]);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService;
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const links = yield* PeerLinks;
  const random = yield* SecureRandom.SecureRandom;
  // Server-lifetime only: restarting invalidates every outstanding decision.
  const entries = new Map<string, Entry>();
  const prune = (now: number) => {
    for (const [id, entry] of entries) if (entry.proposal.expiresAt <= now) entries.delete(id);
  };
  const activeSession = Effect.fn("SettlementRequests.activeSession")(
    function* (id: string, subject: string) {
      const session = Option.getOrNull(
        yield* sessions.getById({ sessionId: AuthSessionId.make(id) }),
      );
      const now = yield* Clock.currentTimeMillis;
      return (
        session !== null &&
        session.subject === subject &&
        session.revokedAt === null &&
        DateTime.toEpochMillis(session.expiresAt) > now &&
        session.scopes.includes(AuthOrchestrationOperateScope)
      );
    },
    Effect.tapCause((cause) => Effect.logWarning("Could not check a settlement session", cause)),
    Effect.orElseSucceed(() => false),
  );
  const linkLive = Effect.fn("SettlementRequests.linkLive")(function* (linkSessionId: string) {
    return (yield* links.enabled) && (yield* activeSession(linkSessionId, "mcp-client"));
  });
  const authorized = (user: AuthenticatedSession) =>
    user.subject !== "mcp-client" && user.scopes.includes(AuthOrchestrationOperateScope)
      ? activeSession(user.sessionId, user.subject)
      : Effect.succeed(false);
  const propose = Effect.fn("SettlementRequests.propose")(function* (
    caller: Caller,
    threadId: ThreadId,
  ) {
    const origin = callerLinkOrigin(caller);
    if (
      !origin ||
      !linkOriginIsFenced(origin) ||
      origin.access === "read-only" ||
      !(yield* linkLive(origin.sessionId))
    ) {
      return yield* denied("Settlement requests require an active writable link.");
    }
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => denied("Cannot read the target thread.")));
    if (!shell || shell.deletedAt !== null || shell.linkOrigin?.sessionId === origin.sessionId) {
      return yield* denied("Only an idle, unsettled thread outside this link can be proposed.");
    }
    yield* assertTargetWithinLimits(caller.limits, shell);
    // Not bound to the caller's run: the agent ends its turn after asking, and the user answers later.
    const key: EntryKey = {
      linkSessionId: origin.sessionId,
      requestNamespace: caller.scope.requestNamespace,
      callerId: caller.caller?.id,
      threadId,
    };
    const requestId = yield* random.uuidV4();
    const now = yield* Clock.currentTimeMillis;
    prune(now);
    const previous = Array.from(entries.values()).find((entry) => sameKey(entry.key, key));
    // A stale request, or a pending one asked under other modes, is replaced; a denial stays
    // until it expires.
    if (
      previous &&
      (previous.status === "stale" ||
        (previous.status === "pending" && !sameLimits(previous.limits, caller.limits)))
    )
      entries.delete(previous.proposal.requestId);
    else if (previous) return { requestId: previous.proposal.requestId, status: previous.status };
    if (!eligibleTarget(shell))
      return yield* denied("Only an idle, unsettled thread outside this link can be proposed.");
    const pendingForLink = Array.from(entries.values()).filter(
      (entry) => entry.status === "pending" && entry.proposal.linkSessionId === origin.sessionId,
    ).length;
    if (entries.size >= MAX_ENTRIES || pendingForLink >= MAX_PENDING_PER_LINK)
      return yield* denied("Too many settlement requests are waiting. Try again later.");
    const proposal = {
      requestId,
      threadId,
      environmentId: caller.scope.environmentId,
      title: shell.title,
      callerLabel: origin.label,
      linkSessionId: origin.sessionId,
      callerThreadId: caller.caller?.id ?? null,
      expiresAt: now + REQUEST_TTL_MS,
    };
    entries.set(requestId, {
      key,
      proposal,
      targetSnapshot: materialTarget(shell),
      limits: caller.limits,
      callerThread: caller.scope.thread,
      status: "pending",
    });
    return { requestId, status: "pending" as const };
  });
  const list = Effect.fn("SettlementRequests.list")(function* (user: AuthenticatedSession) {
    if (!(yield* authorized(user)))
      return yield* requestError("This session cannot review settlements.");
    prune(yield* Clock.currentTimeMillis);
    const pending: Array<SettlementProposal> = [];
    for (const entry of entries.values()) {
      if (entry.status !== "pending") continue;
      // A request whose link has gone can only fail, so the reviewer never sees it.
      if (yield* linkLive(entry.proposal.linkSessionId)) pending.push(entry.proposal);
      else entry.status = "stale";
    }
    return pending;
  });
  const decide = Effect.fn("SettlementRequests.decide")(function* (
    user: AuthenticatedSession,
    input: SettlementDecision,
  ) {
    if (!(yield* authorized(user)))
      return yield* requestError("This session cannot review settlements.");
    prune(yield* Clock.currentTimeMillis);
    const entry = entries.get(input.requestId);
    if (!entry || entry.status !== "pending")
      return yield* requestError("The request expired or was already answered.");
    if (input.decision === "deny") {
      entry.status = "denied";
      return;
    }
    entry.status = "processing";
    const { proposal, limits } = entry;
    const validateSettlement = Effect.fn("SettlementRequests.validateSettlement")(
      function* (shell: OrchestrationV2ThreadShell) {
        if (
          !eligibleTarget(shell) ||
          materialTarget(shell) !== entry.targetSnapshot ||
          !(yield* linkLive(proposal.linkSessionId)) ||
          !(yield* authorized(user))
        )
          return false;
        if (proposal.callerThreadId !== null) {
          // The asking chat must still be the same linked chat on the same provider and modes.
          const current = yield* threads.getThreadShell(proposal.callerThreadId);
          if (
            !current ||
            current.deletedAt !== null ||
            current.archivedAt !== null ||
            current.readOnlyGuestShare ||
            !entry.callerThread ||
            current.providerInstanceId !== entry.callerThread.providerInstanceId ||
            current.linkOrigin?.sessionId !== proposal.linkSessionId ||
            current.runtimeMode !== limits.runtimeMode ||
            current.interactionMode !== limits.interactionMode
          )
            return false;
        }
        return (yield* Clock.currentTimeMillis) < proposal.expiresAt;
      },
      Effect.tapCause((cause) =>
        Effect.logWarning("Could not validate a settlement request", cause),
      ),
      Effect.orElseSucceed(() => false),
    );
    yield* threads
      .dispatch({
        type: "thread.settle",
        threadId: proposal.threadId,
        commandId: CommandId.make(`reviewed-settlement:${proposal.requestId}`),
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, { ...limits, validateSettlement }),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            entry.status = exit._tag === "Success" ? "approved" : "stale";
          }),
        ),
        // Once dispatched, the request must end approved or stale, never stuck processing.
        Effect.uninterruptible,
        Effect.tapCause((cause) => Effect.logWarning("Reviewed settlement failed", cause)),
        Effect.mapError(() =>
          requestError("Could not settle this chat. Its state or access may have changed."),
        ),
      );
  });
  return { propose, list, decide };
});

export class SettlementRequests extends Context.Service<
  SettlementRequests,
  Effect.Success<typeof make>
>()("t3/peer/SettlementRequests") {}
export const layer = Layer.effect(SettlementRequests, make).pipe(Layer.provide(AuthSessions.layer));
