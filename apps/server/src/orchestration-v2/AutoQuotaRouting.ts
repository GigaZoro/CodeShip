import * as Schema from "effect/Schema";
import { usageAccountKey } from "@t3tools/provider-core/server/usageLimits";
import type { CommandId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type {
  AutoRoutingConstraints,
  ModelSelection,
  QuotaProfileBinding,
} from "@t3tools/contracts/modelSelection";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  LinkedWorkflowSeat,
  ProviderWorkflowParticipation,
} from "@t3tools/contracts/providerWorkflow";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { autoModePick } from "@t3tools/shared/serverSettings";
import * as Data from "effect/Data";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as AccountRouting from "./AccountRouting.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { recordQuotaShadow } from "./AutoQuotaShadow.ts";
import { autoQuotaRollout } from "./autoQuotaRollout.ts";
import type { WorkflowAssignmentRetry } from "./AutoWorkflowDemand.ts";
import { chooseQuotaDestination, quotaWorkflowSeats } from "./chooseQuotaDestination.ts";

const encodeLinkedAllowance = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.String,
      Schema.NullOr(Schema.String),
      Schema.Boolean,
      Schema.NullOr(Schema.String),
    ]),
  ),
);
export function linkedQuotaProof(
  projectId: ProjectId,
  threadId: ThreadId,
  receipt: Pick<AutoRouteDecision, "entitlement" | "onCredits" | "accountBinding">,
) {
  return usageAccountKey(
    encodeLinkedAllowance([
      projectId,
      threadId,
      receipt.entitlement,
      receipt.onCredits === true,
      receipt.accountBinding ?? null,
    ]),
  )!;
}
/** The seat an accepted linked profile pins its route to, at launch and at its first message. */
export const acceptedLinkedSeat = (
  binding: QuotaProfileBinding,
  selection: ModelSelection,
): LinkedWorkflowSeat => ({
  participant: {
    id: "accepted",
    targets: [
      {
        driverKind: binding.driver,
        providerInstanceId: selection.instanceId,
        model: selection.model,
        options: selection.options,
      },
    ],
  },
  assignments: [],
  excludedDrivers: [],
});
export class QuotaRouteUnavailable extends Data.TaggedError("QuotaRouteUnavailable")<{
  readonly message: string;
}> {}

type QuotaRouteError =
  | QuotaRouteUnavailable
  | ServerSettingsError
  | ProjectionStoreV2Error
  | ProjectService.ProjectOperationError
  | SqlError
  | Schema.SchemaError;

export interface QuotaDestinationRequest {
  readonly retryOfRunId?: RunId;
  readonly retryWorkflowAssignment?: WorkflowAssignmentRetry;
  readonly linkedSeat?: LinkedWorkflowSeat;
  readonly requestId: CommandId;
  readonly requestedAtMs?: number;
  readonly projectId: ProjectId;
  readonly requesterThreadId?: ThreadId;
  readonly cwd?: string;
  readonly workClass: AutoRouteDecision["workClass"];
  readonly background?: boolean;
  readonly requiredOptions?: ModelSelection["options"];
  readonly routingConstraints?: AutoRoutingConstraints | undefined;
  readonly role?: DelegatedTaskRole;
  readonly runtimeMode?: RuntimeMode;
  readonly reviewOfInstanceId?: ServerProvider["instanceId"];
  readonly workflow?: ProviderWorkflowParticipation;
  readonly declarationTaskId?: NodeId;
  readonly accepts: (provider: ServerProvider, selection: ModelSelection) => boolean;
}

type QuotaAvailability =
  | { readonly kind: "unknown" }
  | {
      readonly kind: "ready";
      readonly selection: ModelSelection;
      readonly driver: ServerProvider["driver"];
      readonly entitlement: string | null;
      readonly onCredits: boolean;
      readonly accountBinding?: string | null;
    }
  | {
      readonly kind: "measured" | "estimated";
      readonly atMs: number;
      readonly selection: ModelSelection;
      readonly driver: ServerProvider["driver"];
    };

export class AutoQuotaRouting extends Context.Service<
  AutoQuotaRouting,
  {
    /** `cachedOnly` judges from current observations without probing providers. */
    readonly availability: (
      request: Omit<QuotaDestinationRequest, "requestId"> & { readonly cachedOnly?: boolean },
    ) => Effect.Effect<QuotaAvailability, QuotaRouteError>;
    readonly select: (
      request: QuotaDestinationRequest,
    ) => Effect.Effect<AutoRouteDecision, QuotaRouteError>;
    readonly shadow: (
      request: QuotaDestinationRequest,
      actual: ModelSelection,
    ) => Effect.Effect<void>;
    readonly withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/orchestration-v2/AutoQuotaRouting") {}

export const layer = Layer.effect(
  AutoQuotaRouting,
  Effect.gen(function* () {
    const accounts = yield* AccountRouting.AccountRouting;
    const projects = yield* ProjectService.ProjectService;
    const instances = yield* ProviderInstanceRegistry;
    const ledger = yield* SqlClient.SqlClient;
    const gate = yield* Semaphore.make(1);
    const mode = yield* autoQuotaRollout;
    const candidates = Effect.fn("AutoQuotaRouting.candidates")(
      function* (input: Omit<QuotaDestinationRequest, "requestId">, cachedOnly: boolean) {
        const cwd =
          input.cwd ?? Option.getOrNull(yield* projects.getById(input.projectId))?.workspaceRoot;
        if (!cwd)
          return yield* new QuotaRouteUnavailable({
            message: "Auto could not identify the destination workspace.",
          });
        const registered = new Set(
          (yield* instances.listInstances)
            .filter((account) => account.enabled)
            .map((account) => account.instanceId),
        );
        const seats = yield* quotaWorkflowSeats(input.projectId, input);
        const background = input.background ?? input.workClass !== "interactive";
        const context = yield* accounts.quotaCandidateContext({
          projectId: input.projectId,
          ...(input.requesterThreadId === undefined
            ? {}
            : { requesterThreadId: input.requesterThreadId }),
          cwd,
          registered,
          ...(input.accepts ? { acceptsSelection: input.accepts } : {}),
          ...(input.requiredOptions?.length ? { requiredOptions: input.requiredOptions } : {}),
          seats: input.linkedSeat ? [...seats, input.linkedSeat.participant] : seats,
          cachedOnly,
          ...(background ? { background: true } : {}),
        });
        const chosen = yield* chooseQuotaDestination(context, input.workClass, input);
        return { chosen, context };
      },
      Effect.provideService(SqlClient.SqlClient, ledger),
    );
    const decide = Effect.fn("AutoQuotaRouting.decide")(
      function* (
        input: QuotaDestinationRequest,
        stage: "canary" | "shadow",
        actual?: ModelSelection,
      ) {
        const requestedAtMs = input.requestedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        const { context, chosen } = yield* candidates(input, stage === "shadow");
        const proposed = chosen.kind === "selected" ? chosen.decision : null;
        const background = input.background ?? input.workClass !== "interactive";
        let legacy =
          actual ??
          autoModePick({
            settings: context.settings,
            accounts: context.providers,
            projectId: input.projectId,
            ...(background ? { background: true } : {}),
          });
        if (!actual && legacy) {
          const candidate = {
            ...context,
            selection: legacy,
            scheduled: input.workClass === "scheduled",
            ...(background ? { background: true } : {}),
            ...(input.routingConstraints === undefined
              ? {}
              : { routingConstraints: input.routingConstraints }),
          };
          const before = AccountRouting.failoverLimitedLaunch(candidate);
          legacy =
            before.failover?.reason === "usageLimit"
              ? before.selection
              : AccountRouting.routeAutoAccount({
                  ...candidate,
                  started: false,
                  currentInstanceId: null,
                });
        }
        yield* recordQuotaShadow({
          ...(input.retryOfRunId === undefined ? {} : { retryOfRunId: input.retryOfRunId }),
          fundingEvidence: context.fundingEvidence ?? "known",
          requestId: input.requestId,
          projectId: input.projectId,
          workClass: input.workClass,
          actual: stage === "shadow" ? (actual ?? null) : (proposed?.selection ?? null),
          proposed,
          legacy,
          rotation: chosen.kind === "selected" ? chosen.rotation : null,
          ...(input.workflow?.rounds ? { requestedRounds: input.workflow.rounds.length } : {}),
          atMs: context.nowMs,
          requestedAtMs,
          mode: stage,
        }).pipe(Effect.ignoreCause({ log: true }));
        return chosen;
      },
      Effect.provideService(SqlClient.SqlClient, ledger),
    );
    return {
      withAdmission: gate.withPermit,
      availability: Effect.fn("AutoQuotaRouting.availability")(function* (input) {
        if (mode !== "canary") return { kind: "unknown" as const };
        const { context, chosen } = yield* candidates(input, input.cachedOnly === true);
        if (chosen.kind === "selected")
          return {
            kind: "ready" as const,
            selection: chosen.decision.selection,
            driver: chosen.decision.driver,
            entitlement: chosen.decision.entitlement,
            ...(chosen.decision.accountBinding === undefined
              ? {}
              : { accountBinding: chosen.decision.accountBinding }),
            onCredits: chosen.decision.onCredits === true,
          };
        const recovery = chosen.recovery;
        if (recovery.kind !== "measured" && recovery.kind !== "estimated")
          return { kind: "unknown" as const };
        const selection = recovery.selection;
        const driver = context.providers.find(
          (provider) => provider.instanceId === selection?.instanceId,
        )?.driver;
        return selection && driver
          ? { kind: recovery.kind, atMs: recovery.atMs, selection, driver }
          : { kind: "unknown" as const };
      }),
      shadow: Effect.fn("AutoQuotaRouting.shadow")(function* (input, actual) {
        if (mode === "shadow")
          yield* decide(input, "shadow", actual).pipe(Effect.ignoreCause({ log: true }));
      }),
      select: Effect.fn("AutoQuotaRouting.select")(function* (input) {
        if (mode !== "canary")
          return yield* new QuotaRouteUnavailable({
            message: "Quota-aware Auto is disabled on this environment.",
          });
        const chosen = yield* decide(input, "canary");
        if (chosen.kind === "selected")
          return {
            ...chosen.decision,
            ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
            ...(input.requiredOptions?.length ? { requiredOptions: input.requiredOptions } : {}),
            ...(input.reviewOfInstanceId === undefined
              ? {}
              : { reviewOfInstanceId: input.reviewOfInstanceId }),
            ...(input.routingConstraints === undefined
              ? {}
              : { routingConstraints: input.routingConstraints }),
          };
        const recovery = chosen.recovery;
        const message =
          recovery.kind === "measured" || recovery.kind === "estimated"
            ? `Auto has no eligible route now. The earliest ${recovery.kind} recovery is ${DateTime.formatIso(DateTime.makeUnsafe(recovery.atMs))}.`
            : "Auto has no eligible provider with verified funding for this workspace. The next available time is unknown.";
        return yield* new QuotaRouteUnavailable({ message });
      }),
    };
  }),
);
