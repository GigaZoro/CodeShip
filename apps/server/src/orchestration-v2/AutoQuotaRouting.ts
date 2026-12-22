import * as Schema from "effect/Schema";
import { usageAccountKey } from "@t3tools/provider-core/server/usageLimits";
import type { CommandId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import {
  AutoRouteExclusion,
  hasVendorExclusions,
  type AutoRoutingConstraints,
  type ModelSelection,
  type QuotaProfileBinding,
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
import * as Cause from "effect/Cause";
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
import type { WorkflowAssignmentRetry } from "./AutoWorkflowDemand.ts";
import {
  chooseQuotaDestination,
  excludesQuotaVendor,
  quotaWorkflowSeats,
} from "./chooseQuotaDestination.ts";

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
export class QuotaRouteUnavailable extends Schema.TaggedError<QuotaRouteUnavailable>()(
  "QuotaRouteUnavailable",
  { message: Schema.String, exclusions: Schema.optionalKey(Schema.Array(AutoRouteExclusion)) },
) {}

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

export function describeAutoRouteExclusions(exclusions: readonly AutoRouteExclusion[] | undefined) {
  if (!exclusions?.length) return "";
  const issues = new Set(exclusions.map((entry) => entry.fundingIssue));
  const guidance = [];
  if (issues.has("missing_chatgpt_workspace"))
    guidance.push(
      "A shared ChatGPT login didn't identify its workspace. In Settings → Providers & models, add a Codex account with Codex's own login.",
    );
  if (issues.has("claude_setup_token"))
    guidance.push(
      "A Claude setup token needs a recent turn whose overage status confirms paid extra usage is off before Auto can use it. First check in that Claude account's settings that extra usage is disabled or capped at zero, then start one chat on that account with a chosen model, not Auto. Or use a regular Claude sign-in with extra usage disabled.",
    );
  if (exclusions.some((entry) => entry.accountIssue === "signed_out"))
    guidance.push("A signed-out account needs a new sign-in in Settings → Providers & models.");
  const accounts = exclusions.map(({ instanceId, model, reason, fundingSource, accountIssue }) =>
    [instanceId, model, reason, fundingSource, accountIssue ?? null]
      .filter((value) => value !== null)
      .join(" "),
  );
  return " " + [...guidance, `Excluded accounts (${accounts.join(", ")}).`].join(" ");
}

type RefusedRoute = Extract<
  Effect.Success<ReturnType<typeof chooseQuotaDestination>>,
  { readonly kind: "unavailable" }
>;

/** Why Auto refused this request; `select` words its message from it. */
function routeRefusal(chosen: RefusedRoute) {
  const { workflowRefusal, recovery } = chosen;
  // A refused participant has no route on any account, so funding and exclusions would mislead.
  if (
    ("demandRefused" in chosen && chosen.demandRefused) ||
    (workflowRefusal && workflowRefusal.reason !== "no_route")
  )
    return "workflow" as const;
  if (recovery.kind === "measured" || recovery.kind === "estimated")
    return "recovery_known" as const;
  return chosen.limited !== undefined
    ? ("usage_limited" as const)
    : ("no_eligible_account" as const);
}

/** A refusal judged when it happened, for `recordRefusal` to write under its caller's key. */
export type AutoRefusalRecord = Omit<Parameters<typeof recordQuotaShadow>[0], "requestId">;

const REFUSAL_SEVERITY = { recovery_known: 0, usage_limited: 1, no_eligible_account: 2 } as const;
// A tier asks for the whole catalog, nearest first; frontier is Auto's own preference.
const WHOLE_CATALOG: AutoRoutingConstraints = { capabilityTier: "frontier" };

// A refusal's record only explains the refusal: its failure is logged by tag, since a defect's
// payload can carry the request's own data.
const withoutRefusalRecord =
  (message: string) =>
  <A, E extends { readonly _tag: string }, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, {
              failure: Option.match(Cause.findErrorOption(cause), {
                onNone: () => "defect",
                onSome: (error) => error._tag,
              }),
            }).pipe(Effect.as(undefined)),
      ),
    );

type UnavailableQuota = {
  readonly exclusions?: readonly AutoRouteExclusion[];
  /** Judges the refusal for `recordRefusal`, on demand: it may probe every account here. */
  readonly judgeRefusal?: Effect.Effect<AutoRefusalRecord | undefined>;
} & (
  | { readonly kind: "unknown" }
  | {
      readonly kind: "usage_limited";
      readonly driver: ServerProvider["driver"];
      readonly accounts: ReadonlyArray<ServerProvider["instanceId"]>;
    }
  | {
      readonly kind: "measured" | "estimated";
      readonly atMs: number;
      readonly selection: ModelSelection;
      readonly driver: ServerProvider["driver"];
      readonly accounts?: ReadonlyArray<ServerProvider["instanceId"]>;
    }
);

type QuotaAvailability =
  | UnavailableQuota
  | {
      readonly kind: "ready";
      readonly selection: ModelSelection;
      readonly driver: ServerProvider["driver"];
      readonly entitlement: string | null;
      readonly onCredits: boolean;
      readonly accountBinding?: string | null;
    };

export class AutoQuotaRouting extends Context.Service<
  AutoQuotaRouting,
  {
    /**
     * `cachedOnly` judges from current observations without probing providers. Otherwise a
     * refusal carries `judgeRefusal`, for a caller that may skip the request without `select`.
     */
    readonly availability: (
      request: Omit<QuotaDestinationRequest, "requestId"> & {
        readonly cachedOnly?: boolean;
      },
    ) => Effect.Effect<QuotaAvailability, QuotaRouteError>;
    readonly select: (
      request: QuotaDestinationRequest,
    ) => Effect.Effect<AutoRouteDecision, QuotaRouteError>;
    /** Records, once per `requestKey`, a refusal `availability` judged for a request then skipped. */
    readonly recordRefusal: (refusal: AutoRefusalRecord, requestKey: string) => Effect.Effect<void>;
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
    const candidates = Effect.fn("AutoQuotaRouting.candidates")(
      function* (
        input: Omit<QuotaDestinationRequest, "requestId">,
        reads: { readonly cachedOnly: boolean; readonly machineWide?: boolean },
      ) {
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
        const restricted =
          input.workClass === "scheduled" && hasVendorExclusions(input.routingConstraints);
        const context = yield* accounts.quotaCandidateContext({
          projectId: input.projectId,
          ...(input.requesterThreadId === undefined
            ? {}
            : { requesterThreadId: input.requesterThreadId }),
          cwd,
          registered,
          refreshUnavailable: restricted,
          acceptsSelection: restricted
            ? (provider, selection) =>
                !excludesQuotaVendor(input.routingConstraints, provider.driver, selection.model) &&
                input.accepts(provider, selection)
            : input.accepts,
          ...(input.requiredOptions?.length ? { requiredOptions: input.requiredOptions } : {}),
          includeTierAlternatives:
            input.routingConstraints?.capabilityTier !== undefined ||
            input.routingConstraints?.minTier !== undefined,
          seats: input.linkedSeat ? [...seats, input.linkedSeat.participant] : seats,
          ...(input.retryOfRunId === undefined ? {} : { retrying: true }),
          cachedOnly: reads.cachedOnly,
          ...(background ? { background: true } : {}),
          ...(reads.machineWide ? { machineWide: true } : {}),
        });
        const chosen = yield* chooseQuotaDestination(context, input.workClass, input);
        if (chosen.exclusions.length || (chosen.kind === "selected" && chosen.comparisonFailure)) {
          yield* Effect.annotateCurrentSpan({
            ...(chosen.kind === "selected" && chosen.comparisonFailure
              ? { "auto.comparison_failure": chosen.comparisonFailure }
              : {}),
            "auto.exclusions": chosen.exclusions.map(
              ({ instanceId, model, reason, fundingSource }) =>
                [instanceId, model ?? "", reason, fundingSource].join(" "),
            ),
          });
        }
        return { chosen, context };
      },
      Effect.provideService(SqlClient.SqlClient, ledger),
    );
    // Machine health counts refusals that hold for any request here, so one whose own limits
    // (workflow, vendor, tier, runtime mode, review target, project and background policy) left no
    // route is judged without them. That pass reads what the request left unread with the same
    // turn-free probes any request makes. Undefined when the machine has room: a route, or a
    // workflow refusal, which says nothing of the accounts.
    const openRefusal = Effect.fn("AutoQuotaRouting.openRefusal")(function* (
      input: Omit<QuotaDestinationRequest, "requestId">,
      requiredOptions: ModelSelection["options"] | undefined,
    ) {
      const { chosen, context } = yield* candidates(
        {
          projectId: input.projectId,
          workClass: input.workClass,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.requesterThreadId === undefined
            ? {}
            : { requesterThreadId: input.requesterThreadId }),
          background: false,
          routingConstraints: WHOLE_CATALOG,
          ...(requiredOptions?.length ? { requiredOptions } : {}),
          accepts: () => true,
        },
        { cachedOnly: false, machineWide: true },
      );
      if (chosen.kind === "selected") return undefined;
      const refusal = routeRefusal(chosen);
      return refusal === "workflow" ? undefined : { refusal, chosen, context };
    });
    const machineRefusal = Effect.fn("AutoQuotaRouting.machineRefusal")(function* (
      input: Omit<QuotaDestinationRequest, "requestId">,
      own: {
        readonly chosen: RefusedRoute;
        readonly context: Effect.Success<ReturnType<typeof candidates>>["context"];
      },
    ) {
      const constrained = { refusal: "constrained" as const, ...own };
      const whole = yield* openRefusal(input, undefined);
      if (!whole) return constrained;
      // A model only the request's explicit options qualify, which Auto's own profile passes over,
      // is room too.
      const asked = input.requiredOptions?.length
        ? yield* openRefusal(input, input.requiredOptions)
        : whole;
      if (!asked) return constrained;
      const machine =
        REFUSAL_SEVERITY[asked.refusal] < REFUSAL_SEVERITY[whole.refusal] ? asked : whole;
      const ownRefusal = routeRefusal(own.chosen);
      // This request saw at least as much room as it reports, so the machine has that room too.
      return ownRefusal === "workflow" ||
        REFUSAL_SEVERITY[machine.refusal] <= REFUSAL_SEVERITY[ownRefusal]
        ? machine
        : { refusal: ownRefusal, ...own };
    });
    const judgeRefusal = Effect.fn("AutoQuotaRouting.judgeRefusal")(function* (
      input: Omit<QuotaDestinationRequest, "requestId">,
      { chosen, context }: Effect.Success<ReturnType<typeof candidates>>,
      requestedAtMs: number,
    ) {
      const machine =
        chosen.kind === "selected" || input.retryOfRunId !== undefined
          ? undefined
          : yield* machineRefusal(input, { chosen, context });
      const exclusions = machine?.chosen.exclusions ?? chosen.exclusions;
      const record: AutoRefusalRecord = {
        ...(input.retryOfRunId === undefined ? {} : { retryOfRunId: input.retryOfRunId }),
        fundingEvidence:
          chosen.kind === "selected"
            ? chosen.fundingEvidence
            : exclusions.some((entry) => entry.reason === "funding_unverified")
              ? "unknown"
              : ((machine?.context ?? context).catalogEvidence ?? "unknown"),
        ...(exclusions.length ? { exclusions } : {}),
        ...(machine ? { refusal: machine.refusal } : {}),
        projectId: input.projectId,
        workClass: input.workClass,
        proposed: chosen.kind === "selected" ? chosen.decision : null,
        rotation: chosen.kind === "selected" ? chosen.rotation : null,
        ...(input.workflow?.rounds ? { requestedRounds: input.workflow.rounds.length } : {}),
        atMs: context.nowMs,
        requestedAtMs,
      };
      return record;
    });
    const writeRecord = (record: AutoRefusalRecord, requestId: string) =>
      recordQuotaShadow({ ...record, requestId }).pipe(
        Effect.provideService(SqlClient.SqlClient, ledger),
      );
    const decide = Effect.fn("AutoQuotaRouting.decide")(function* (input: QuotaDestinationRequest) {
      const requestedAtMs = input.requestedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const decided = yield* candidates(input, { cachedOnly: false });
      yield* judgeRefusal(input, decided, requestedAtMs).pipe(
        Effect.flatMap((record) => writeRecord(record, input.requestId)),
        withoutRefusalRecord("Auto could not record a refusal"),
      );
      return decided.chosen;
    });
    return {
      withAdmission: gate.withPermit,
      availability: Effect.fn("AutoQuotaRouting.availability")(function* (input) {
        const requestedAtMs = input.requestedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        const decided = yield* candidates(input, { cachedOnly: input.cachedOnly === true });
        const { context, chosen } = decided;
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
        const { recovery, exclusions, limited } = chosen;
        // Judges the refusal its caller acted on, from this request's own reading.
        const kept = {
          exclusions,
          ...(input.cachedOnly
            ? {}
            : {
                judgeRefusal: judgeRefusal(input, decided, requestedAtMs).pipe(
                  withoutRefusalRecord("Auto could not judge a refusal to record"),
                ),
              }),
        };
        const unavailable = limited
          ? {
              kind: "usage_limited" as const,
              driver: limited.driver,
              accounts: limited.accounts,
              ...kept,
            }
          : { kind: "unknown" as const, ...kept };
        if (recovery.kind !== "measured" && recovery.kind !== "estimated") return unavailable;
        const selection = recovery.selection;
        const driver = context.providers.find(
          (provider) => provider.instanceId === selection?.instanceId,
        )?.driver;
        return selection && driver
          ? {
              kind: recovery.kind,
              atMs: recovery.atMs,
              ...kept,
              selection,
              driver,
              ...(limited === undefined ? {} : { accounts: limited.accounts }),
            }
          : unavailable;
      }),
      recordRefusal: Effect.fn("AutoQuotaRouting.recordRefusal")(
        (refusal, requestKey) => writeRecord(refusal, requestKey),
        withoutRefusalRecord("Auto could not record a refusal"),
      ),
      select: Effect.fn("AutoQuotaRouting.select")(function* (input) {
        const chosen = yield* decide(input);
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
        const { recovery, workflowRefusal } = chosen;
        const refusal = routeRefusal(chosen);
        if (refusal === "workflow")
          return yield* new QuotaRouteUnavailable({
            message:
              workflowRefusal?.message ??
              "Auto could not match this request to an accepted workflow declaration or assignment, so it has no route for it.",
          });
        const message =
          refusal === "recovery_known" &&
          (recovery.kind === "measured" || recovery.kind === "estimated")
            ? `Auto has no eligible route now. The earliest ${recovery.kind} recovery is ${DateTime.formatIso(DateTime.makeUnsafe(recovery.atMs))}.`
            : refusal === "usage_limited"
              ? "Auto has no eligible route now. Every eligible provider is currently usage-limited and the next available time is unknown."
              : "Auto has no eligible provider with verified funding for this workspace. The next available time is unknown.";
        return yield* new QuotaRouteUnavailable({
          message:
            message +
            (workflowRefusal ? ` ${workflowRefusal.message}` : "") +
            describeAutoRouteExclusions(chosen.exclusions),
          exclusions: chosen.exclusions,
        });
      }),
    };
  }),
);
