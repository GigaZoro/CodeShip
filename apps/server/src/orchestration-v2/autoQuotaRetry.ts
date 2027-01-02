import {
  CommandId,
  type NodeId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import {
  appendAutoRouteRefusal,
  MAX_AUTO_ROUTE_REFUSALS,
  type AutoRouteDecision,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { usageAccountUnnamed } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderWorkflowParticipation } from "@t3tools/contracts/providerWorkflow";
import {
  AutoAccountCheckOfflineError,
  type AutoStartAccountUnanswered,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { isModelHiddenForProvider } from "@t3tools/shared/serverSettings";
import {
  AUTO_ACCOUNT_USAGE_LIMITED_FAILURE_CODE,
  AUTO_MODEL_HIDDEN_FAILURE_CODE,
} from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import type { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { unansweredAutoProbe } from "../provider/autoProbe.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { type AccountRouting, listedModel } from "./AccountRouting.ts";
import {
  autoQuotaAccountBinding,
  autoQuotaCapacities,
  autoQuotaEntitlementKey,
} from "./autoQuotaCapacity.ts";
import { assignmentQuotaRequirements, type AutoQuotaRouting } from "./AutoQuotaRouting.ts";
import type { EventSinkV2 } from "./EventSink.ts";
import { NetworkProbe } from "./NetworkProbe.ts";

/** `failure` is the reason the user can act on: the chosen account's usage limit, which settles the
 * run as one, or a model hidden since Auto chose it. */
export class AutoQuotaFundingUnverified extends Schema.TaggedError<AutoQuotaFundingUnverified>()(
  "AutoQuotaFundingUnverified",
  { message: Schema.String, failure: Schema.optional(OrchestrationV2ProviderFailure) },
) {}

export const verifyInitializedAutoRoute = Effect.fn("AutoQuotaRouting.verifyInitializedRoute")(
  function* (input: {
    readonly decision: AutoRouteDecision;
    readonly planOnly?: true | undefined;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly cwd: string | null;
    readonly registered: ReadonlySet<AutoRouteDecision["selection"]["instanceId"]>;
    readonly registry: Pick<
      ProviderRegistry["Service"],
      | "observeAutoStartAccount"
      | "observeAutoStartModels"
      | "observeAutoStartFunding"
      | "confirmAutoCredentialOwner"
    >;
    readonly accounts: Pick<AccountRouting["Service"], "quotaCandidateContext">;
  }) {
    const { decision, cwd } = input;
    const { instanceId, model } = decision.selection;
    if (!cwd)
      return yield* new AutoQuotaFundingUnverified({
        message: "The initialized provider workspace is unknown.",
      });
    // Offline, every account fails its checks, so it is a lost connection to retry, not a refusal.
    const failUnlessOffline = Effect.fnUntraced(function* (
      error: AutoStartAccountUnanswered | AutoQuotaFundingUnverified,
    ) {
      const isOnline = yield* NetworkProbe;
      return yield* (yield* isOnline) ? error : new AutoAccountCheckOfflineError({ instanceId });
    });
    const answered = <A>(check: Effect.Effect<A, AutoStartAccountUnanswered>) =>
      check.pipe(Effect.catchTags({ AutoStartAccountUnanswered: failUnlessOffline }));
    const observed = input.registry.observeAutoStartAccount
      ? yield* answered(input.registry.observeAutoStartAccount(instanceId))
      : null;
    if (!observed)
      return yield* failUnlessOffline(
        new AutoQuotaFundingUnverified({
          message: "Auto could not verify the active provider account.",
        }),
      );
    const models = input.registry.observeAutoStartModels
      ? yield* answered(input.registry.observeAutoStartModels({ provider: observed, cwd }))
      : undefined;
    const context = yield* input.accounts.quotaCandidateContext({
      projectId: input.projectId,
      planOnly: input.planOnly,
      cwd,
      requesterThreadId: input.threadId,
      registered: input.registered,
      seats: [{ id: "auto-start", targets: [{ providerInstanceId: instanceId, model }] }],
      cachedOnly: true,
      starting: { instanceId, models },
    });
    const current = context.providers.find((p) => p.instanceId === instanceId);
    if (
      !current ||
      current.driver !== decision.driver ||
      !Equal.equals(current.auth, observed.auth) ||
      !context.executableInstanceIds.has(instanceId)
    ) {
      return yield* new AutoQuotaFundingUnverified({
        message: "The selected account is no longer available.",
      });
    }
    if (isModelHiddenForProvider(context.settings, instanceId, listedModel(current, model))) {
      const message =
        "The model Auto chose for this chat is now hidden in Settings. Retry to let Auto choose again.";
      return yield* new AutoQuotaFundingUnverified({
        message,
        failure: makeProviderFailure({
          class: "validation_error",
          message,
          code: AUTO_MODEL_HIDDEN_FAILURE_CODE,
          retryable: true,
        }),
      });
    }
    const peers = context.providers.filter(
      (provider) =>
        context.executableInstanceIds.has(provider.instanceId) &&
        provider.instanceId !== instanceId,
    );
    const matchesEntitlement =
      autoQuotaEntitlementKey(observed, [...peers, observed]) === decision.entitlement;
    const observedBinding = autoQuotaAccountBinding(observed, context.settings);
    const fingerprint = observed.usageLimits?.credentialFingerprint;
    // Earlier decisions named only the allowance; a shared account key cannot identify its login.
    const legacyCredential =
      decision.accountBinding === undefined &&
      decision.entitlement !== null &&
      observed.usageLimits?.accountKey === undefined &&
      fingerprint !== undefined &&
      current.usageLimits?.credentialFingerprint === fingerprint;
    // An account the read could not name may still be the chosen one, so only its owner check refuses.
    const unnamed =
      !matchesEntitlement &&
      usageAccountUnnamed(observed.driver, observed.usageLimits, observed.auth.profileId);
    const owner =
      (unnamed ||
        (matchesEntitlement && (decision.accountBinding !== undefined || legacyCredential))) &&
      input.registry.confirmAutoCredentialOwner
        ? yield* answered(input.registry.confirmAutoCredentialOwner(observed))
        : undefined;
    if (unnamed && owner !== false)
      return yield* answered(unansweredAutoProbe("credential_owner", "no_owner"));
    const binding =
      legacyCredential && owner === true ? observedBinding : (decision.accountBinding ?? null);
    const modelIncludesFunding =
      current.models.find((entry) => entry.slug === model)?.funding === "included";
    if (
      owner === false ||
      observedBinding !== binding ||
      autoQuotaAccountBinding(current, context.settings) !== binding ||
      (binding === null &&
        (current.auth.fundingScope === "workspace" ||
          ((decision.accountBinding === undefined || current.auth.status === "authenticated") &&
            !modelIncludesFunding))) ||
      !matchesEntitlement
    ) {
      return yield* new AutoQuotaFundingUnverified({
        message:
          "The selected provider login could not be confirmed. Start a new run with Auto to select a provider again.",
      });
    }
    const funding = new Map(context.workspaceFundingByModel);
    if (current.auth.fundingScope === "workspace") {
      const actual =
        input.registry.observeAutoStartFunding === undefined
          ? "unknown"
          : yield* answered(
              input.registry.observeAutoStartFunding({ provider: current, cwd, model }),
            );
      funding.set(instanceId, new Map([[model, actual]]));
    }
    const route = autoQuotaCapacities({
      ...context,
      selections: [decision.selection],
      workspaceFundingByModel: funding,
    })
      .find(
        (entitlement) =>
          entitlement.driver === decision.driver && entitlement.key === decision.entitlement,
      )
      ?.routes.find(
        (candidate) =>
          candidate.onCredits === (decision.onCredits === true) &&
          modelSelectionsEqual(candidate.selection, decision.selection),
      );
    if (route === undefined)
      return yield* new AutoQuotaFundingUnverified({
        message: "Auto could not confirm the selected login and funding for this workspace.",
      });
    // A login whose renewal just failed says nothing about its usage, and is tried again in minutes.
    if (route.refusal?.authRefreshFailure)
      return yield* answered(unansweredAutoProbe("credential_owner", "login_refresh_cooldown"));
    if (route.recovery.kind !== "ready") {
      const message = "The account Auto chose for this chat has reached its usage limit.";
      return yield* new AutoQuotaFundingUnverified({
        message,
        failure: makeProviderFailure({
          class: "usage_limit",
          message,
          code: AUTO_ACCOUNT_USAGE_LIMITED_FAILURE_CODE,
          retryable: true,
          // Recovery resumes at this time, so a guessed end stays out, as for a provider's refusal.
          resetAt:
            route.recovery.kind === "measured"
              ? DateTime.formatIso(DateTime.makeUnsafe(route.recovery.atMs))
              : null,
          modelScope: route.refusal?.modelScope,
        }),
      });
    }
    return current.auth.fundingScope === "workspace"
      ? {
          auth: current.auth,
          checkedAt: current.checkedAt,
          ...(current.usageLimits === undefined ? {} : { usageLimits: current.usageLimits }),
        }
      : null;
  },
);

export const retryRefusedAutoRun = Effect.fn("AutoQuotaRouting.retryRefusedRun")(function* (input: {
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly thread: OrchestrationV2AppThread;
  readonly root: OrchestrationV2ExecutionNode;
  readonly previousThread: OrchestrationV2ProviderThread;
  readonly cwd: string;
  readonly routes: Pick<AutoQuotaRouting["Service"], "withAdmission" | "select">;
  readonly adapters: Pick<ProviderAdapterRegistryV2["Service"], "get">;
  readonly parentTask?: OrchestrationV2Subagent;
  readonly role?: DelegatedTaskRole;
  readonly workflow?: ProviderWorkflowParticipation;
  readonly declarationTaskId?: NodeId;
  readonly runtimeMode: RuntimeMode;
  readonly sink: Pick<EventSinkV2["Service"], "writeIfRunCurrent" | "workflowRetryFingerprint">;
  readonly ids: IdAllocatorV2["Service"];
}) {
  const { run, attempt, root, thread, previousThread, ids } = input;
  const current = run.autoRoute;
  const expectedStatus = run.status;
  if (
    current === undefined ||
    current.linkedBinding !== undefined ||
    (expectedStatus !== "running" && expectedStatus !== "starting")
  )
    return false;
  const parent = input.parentTask;
  const ownerTaskId =
    run.delegatedTaskId ??
    (thread.lineage.relationshipToParent === "subagent" &&
    thread.forkedFrom?.type === "node" &&
    run.ordinal === 1
      ? thread.forkedFrom.nodeId
      : undefined);
  if (
    current.workClass === "delegated" &&
    (!parent ||
      parent.id !== ownerTaskId ||
      parent.childThreadId !== thread.id ||
      parent.threadId !== thread.lineage.parentThreadId ||
      parent.remoteChild ||
      !parent.runId ||
      parent.origin !== "app_owned" ||
      parent.driver !== current.driver ||
      !parent.modelSelection ||
      !modelSelectionsEqual(parent.modelSelection, current.selection))
  )
    return false;
  // Leave room for the final refusal. Cycling out an earlier exclusion could restart the chain.
  const refused = appendAutoRouteRefusal(run, current, yield* DateTime.now);
  if (refused.length >= MAX_AUTO_ROUTE_REFUSALS) return false;
  const excluded = new Set(refused.map((decision) => decision.selection.instanceId));
  const commandId = CommandId.make(`auto-refusal:${attempt.id}`);
  if (input.role !== undefined && current.role !== undefined && input.role !== current.role)
    return false;
  if (current.workClass === "delegated" && current.runtimeMode === undefined) return false;
  const role = input.role ?? current.role;
  if (role === "review" && current.reviewOfInstanceId === undefined) return false;
  return yield* input.routes.withAdmission(
    Effect.gen(function* () {
      const declarationId =
        parent?.workflowParticipation && (parent.workflowParticipation.declaredBy ?? parent.id);
      const snapshot =
        declarationId && input.sink.workflowRetryFingerprint
          ? yield* input.sink.workflowRetryFingerprint(thread.projectId, declarationId)
          : null;
      if (declarationId && !snapshot) return false;
      const replacement = yield* input.routes
        .select({
          requestId: commandId,
          retryOfRunId: run.id,
          ...(parent?.workflowParticipation
            ? { retryWorkflowAssignment: { taskId: parent.id, expectedDriver: parent.driver } }
            : {}),
          projectId: thread.projectId,
          cwd: input.cwd,
          requesterThreadId: thread.id,
          workClass: current.workClass,
          ...(current.requiredOptions === undefined
            ? {}
            : { requiredOptions: current.requiredOptions }),
          ...(role === undefined ? {} : { role }),
          ...(current.runtimeMode === undefined ? {} : { runtimeMode: current.runtimeMode }),
          ...(current.reviewOfInstanceId === undefined
            ? {}
            : { reviewOfInstanceId: current.reviewOfInstanceId }),
          ...(current.routingConstraints === undefined
            ? {}
            : { routingConstraints: current.routingConstraints }),
          ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
          ...(input.declarationTaskId === undefined
            ? {}
            : { declarationTaskId: input.declarationTaskId }),
          ...assignmentQuotaRequirements(
            thread.reviewAssignment,
            input.runtimeMode,
            (provider) =>
              !excluded.has(provider.instanceId) &&
              (current.runtimeMode === undefined ||
                !provider.supportedRuntimeModes?.length ||
                provider.supportedRuntimeModes.includes(current.runtimeMode)),
          ),
        })
        .pipe(Effect.option);
      if (Option.isNone(replacement)) return false;
      const choice = replacement.value;
      if (excluded.has(choice.selection.instanceId)) return false;
      const now = yield* DateTime.now;
      const ordinal = attempt.attemptOrdinal + 1;
      const nextAttemptId = ids.derive.runAttempt({ runId: run.id, attemptOrdinal: ordinal });
      const providerThreadId = ids.derive.providerThread({
        driver: choice.driver,
        nativeThreadId: `pending:${run.id}:${ordinal}`,
      });
      const adapter = yield* input.adapters.get(choice.selection.instanceId);
      const capabilities = yield* adapter.getCapabilities();
      const nextSessionId = capabilities.sessions.supportsMultipleProviderThreadsPerSession
        ? ids.derive.providerSession({ providerInstanceId: choice.selection.instanceId })
        : yield* ids.allocate.providerSession({
            providerInstanceId: choice.selection.instanceId,
            threadId: thread.id,
          });
      const destination: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        appThreadId: thread.id,
        providerInstanceId: choice.selection.instanceId,
        driver: choice.driver,
        providerSessionId: nextSessionId,
        ownerNodeId: null,
        firstRunOrdinal: run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds: [],
        forkedFrom: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        createdAt: now,
        updatedAt: now,
      };
      const oldThread = {
        ...previousThread,
        status:
          previousThread.nativeThreadRef === null ? ("not_loaded" as const) : ("idle" as const),
        updatedAt: now,
      };
      const nextAttempt: OrchestrationV2RunAttempt = {
        id: nextAttemptId,
        runId: run.id,
        attemptOrdinal: ordinal,
        rootNodeId: root.id,
        providerInstanceId: choice.selection.instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "retry",
        status: "pending",
        startedAt: null,
        completedAt: null,
        explicitWorktreeRetry: false,
      };
      const rows = [
        {
          type: "run-attempt.updated",
          payload: { ...attempt, status: "superseded", completedAt: now },
        },
        { type: "provider-thread.updated", payload: oldThread },
        { type: "provider-thread.updated", payload: destination },
        { type: "run-attempt.created", payload: nextAttempt },
        {
          type: "node.updated",
          payload: {
            ...root,
            providerThreadId,
            providerTurnId: null,
            status: "pending",
            startedAt: null,
            completedAt: null,
          },
        },
        {
          type: "run.updated",
          payload: {
            ...run,
            providerInstanceId: choice.selection.instanceId,
            modelSelection: choice.selection,
            providerThreadId,
            activeAttemptId: nextAttemptId,
            status: "starting",
            startedAt: null,
            completedAt: null,
            autoRoute: choice,
            autoRouteRefusals: refused,
          },
        },
      ] as const;
      const events: OrchestrationV2DomainEvent[] = [];
      for (const event of rows) {
        events.push({
          ...event,
          id: yield* ids.allocate.event(),
          threadId: thread.id,
          runId: run.id,
          occurredAt: now,
        });
      }
      const threadRouteEvent = {
        id: yield* ids.allocate.event(),
        threadId: thread.id,
        runId: run.id,
        occurredAt: now,
        type: "thread.model-selection-updated" as const,
        payload: {
          ...thread,
          providerInstanceId: choice.selection.instanceId,
          // A client sends the chat's selection back; without the mark that takes it off Auto.
          modelSelection: { ...choice.selection, quotaAwareAuto: true as const },
          activeProviderThreadId: providerThreadId,
          updatedAt: now,
        },
      };
      const written = yield* input.sink.writeIfRunCurrent({
        threadId: thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus,
        commandId,
        events: [threadRouteEvent, ...events],
        rebindThreadSelectionFrom: current.selection,
        ...(parent === undefined
          ? {}
          : {
              rebindParentTask: {
                observed: parent,
                driver: choice.driver,
                selection: choice.selection,
                childProviderThreadId: providerThreadId,
                ...(declarationId && snapshot
                  ? {
                      workflow: {
                        declarationId,
                        projectId: thread.projectId,
                        fingerprint: snapshot,
                      },
                    }
                  : {}),
                taskEventId: yield* ids.allocate.event(),
                itemEventId: yield* ids.allocate.event(),
                nodeEventId: yield* ids.allocate.event(),
                at: now,
              },
            }),
        effects: [
          {
            id: `effect:${commandId}:provider-turn.start:${run.id}`,
            commandId,
            threadId: thread.id,
            request: { type: "provider-turn.start", runId: run.id },
          },
        ],
      });
      // A stale refusal's attempt has already lost ownership and must not finalize its replacement.
      return written.parentTaskDeclined !== true;
    }),
  );
});
