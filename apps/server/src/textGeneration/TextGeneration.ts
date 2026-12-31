import * as Cause from "effect/Cause";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import {
  CLAUDE_MODEL_FAMILIES,
  hasAutomaticUsageRoom,
  hasUsableApiCredit,
  isMeteredAntigravity,
  isPayPerUseAccount,
  isSubscriptionAccount,
  shouldUseClaudeApiCredits,
} from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { ApiCreditBalance } from "../provider/ApiCreditBalance.ts";
import {
  readActiveRunCounts,
  recordedLimitHolds,
  routeAccount,
  runLiftsScope,
} from "../orchestration-v2/AccountRouting.ts";
import * as AutoQuotaRouting from "../orchestration-v2/AutoQuotaRouting.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationUsageRepository from "../persistence/TextGenerationUsage.ts";
import {
  TextGenerationAttribution,
  TextGenerationRequiresApiCredit,
  type TextGenerationCallUsage,
  TextGenerationUsageSink,
  unknownCallUsage,
} from "./TextGenerationUsage.ts";

interface GenerationTarget {
  readonly modelSelection: ModelSelection;
  readonly projectId?: ProjectId | null | undefined;
  readonly cwd: string;
}

type RecordedLimits = Map<ProviderInstanceId, Array<ProjectionStore.RecordedUsageLimit>>;
/** The account a call reached, once its provider is resolved. */
interface Attempt {
  ran?: { readonly instanceId: ProviderInstanceId; readonly subscription: boolean };
}

// The account's allowance is used up, as each text generator words it, so another account can
// take the call. Rate limits are left out: they clear in moments, not hours.
const USAGE_LIMIT_DETAIL =
  /\b(?:usage[\s_-]+limit|(?:5-hour|weekly|session|daily|monthly)\s+limit\s+reached|you(?:'ve|\s+have)\s+(?:hit|reached)\s+(?:your|the)\s+(?:[a-z0-9-]+\s+)?limit|exceeded\s+(?:your\s+)?(?:current\s+)?quota|insufficient[\s_]+quota|quota[\s_]+(?:exceeded|exhausted)|resource[\s_]+exhausted)\b/i;
const RATE_LIMIT_DETAIL = /\b(?:rate[\s_-]*limit(?:ed)?|too\s+many\s+requests|429)\b/i;

/** How a usage refusal holds the account: `modelScope` names the one model family it limits. */
interface UsageLimitRefusal {
  readonly modelScope?: string;
}

/** The refusal, when the provider refused the call because the account is out of usage. */
function usageLimitRefusal(error: TextGenerationError): UsageLimitRefusal | undefined {
  if (
    error.retryable !== false ||
    RATE_LIMIT_DETAIL.test(error.detail) ||
    !USAGE_LIMIT_DETAIL.test(error.detail)
  ) {
    return undefined;
  }
  const words = error.detail.toLowerCase().split(/[^a-z0-9]+/);
  const modelScope = CLAUDE_MODEL_FAMILIES.find((family) => words.includes(family));
  return modelScope === undefined ? {} : { modelScope };
}

type UsageOutcome = Pick<
  TextGenerationUsageRepository.TextGenerationUsageRow,
  "outcome" | "errorDetail"
>;

const usageOutcome = (exit: Exit.Exit<unknown, TextGenerationError>): UsageOutcome =>
  Exit.isSuccess(exit)
    ? { outcome: "succeeded", errorDetail: null }
    : Cause.hasInterruptsOnly(exit.cause)
      ? { outcome: "interrupted", errorDetail: null }
      : {
          outcome: "failed",
          errorDetail: Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.detail ?? null,
        };

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  ManualStepReviewGenerationInput,
  ManualStepReviewGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateManualStepReview"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance, TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.filterOrFail(
      (instance): instance is ProviderInstance => instance !== undefined,
      () =>
        new TextGenerationError({
          operation,
          detail: `No provider instance registered for id '${instanceId}'.`,
          retryable: false,
        }),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const usageRepository = yield* TextGenerationUsageRepository.TextGenerationUsageRepository;
  const recordUsage = Effect.fn("TextGeneration.recordUsage")(function* (
    operation: TextGenerationOp,
    instance: ProviderInstance,
    calls: ReadonlyArray<TextGenerationCallUsage>,
    { outcome, errorDetail }: UsageOutcome,
  ) {
    const { threadId, demandId } = yield* TextGenerationAttribution;
    const occurredAt = DateTime.formatIso(yield* DateTime.now);
    yield* usageRepository
      .record(
        calls.map((call) => ({
          ...call,
          driver: instance.driverKind,
          providerInstanceId: instance.instanceId,
          operation,
          threadId,
          demandId,
          outcome,
          errorDetail,
          occurredAt,
        })),
      )
      .pipe(
        // The ledger runs as the generation's finalizer, so a defect would replace its result.
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record text generation usage", { operation, cause }),
        ),
      );
  });
  const quota = yield* Effect.serviceOption(AutoQuotaRouting.AutoQuotaRouting);
  const balances = yield* Effect.serviceOption(ApiCreditBalance);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  // Limits only steer; a failed read leaves every account usable.
  const readLimits = (
    operation: TextGenerationOp,
    now: number,
    snapshots: Parameters<typeof runLiftsScope>[0],
  ): Effect.Effect<RecordedLimits> =>
    Option.isNone(projections)
      ? Effect.succeed(new Map())
      : projections.value
          .getUsageLimitedProviderInstances(DateTime.makeUnsafe(now), runLiftsScope(snapshots))
          .pipe(
            Effect.map(
              (limits): RecordedLimits =>
                new Map([...limits].map(([instanceId, refusals]) => [instanceId, [...refusals]])),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("TextGeneration.limits-unavailable", { operation, cause }).pipe(
                Effect.as<RecordedLimits>(new Map()),
              ),
            ),
          );
  const recordRefusal = Effect.fn("TextGeneration.recordRefusal")(
    function* (
      operation: TextGenerationOp,
      instanceId: ProviderInstanceId,
      refusedAt: DateTime.Utc,
      refusal: UsageLimitRefusal,
    ) {
      if (Option.isSome(projections)) {
        yield* projections.value.recordUsageLimitRefusal({
          providerInstanceId: instanceId,
          refusedAt,
          ...refusal,
        });
      }
    },
    (effect, operation, instanceId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("TextGeneration.record-usage-limit-failed", {
            operation,
            providerInstanceId: instanceId,
            cause,
          }),
        ),
      ),
  );
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    target: GenerationTarget,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const refused: RecordedLimits = new Map();
    const attempt: Attempt = {};
    // Holds the account that refused for usage, here and for later calls; false when it did not.
    const noteRefusal = Effect.fnUntraced(function* (exit: Exit.Exit<A, TextGenerationError>) {
      const ran = attempt.ran;
      const error = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined;
      const refusal =
        ran === undefined || error === undefined ? undefined : usageLimitRefusal(error);
      if (ran === undefined || refusal === undefined) return false;
      const refusedAt = yield* DateTime.now;
      // Chat routing weighs a paid account by its billing state, not by refusals.
      if (ran.subscription) yield* recordRefusal(operation, ran.instanceId, refusedAt, refusal);
      refused.set(ran.instanceId, [
        ...(refused.get(ran.instanceId) ?? []),
        { resetAt: null, refusedAt: DateTime.formatIso(refusedAt), ...refusal },
      ]);
      return true;
    });
    const first = yield* Effect.exit(generateOnce(operation, target, invoke, refused, attempt));
    // Read through a closure: TypeScript keeps `attempt.ran` narrowed after the `delete` below.
    const reached = () => attempt.ran?.instanceId;
    const refusedInstance = reached();
    if (!(yield* noteRefusal(first))) return yield* first;
    delete attempt.ran;
    const second = yield* Effect.exit(generateOnce(operation, target, invoke, refused, attempt));
    // No other account could take it: the provider's own refusal says more than "no account".
    if (
      attempt.ran === undefined &&
      Exit.isFailure(second) &&
      Option.isSome(Cause.findErrorOption(second.cause))
    ) {
      return yield* first;
    }
    yield* noteRefusal(second);
    if (Exit.isSuccess(second)) {
      yield* Effect.logInfo("TextGeneration.moved-off-usage-limit", {
        operation,
        from: refusedInstance,
        to: reached(),
      });
    }
    return yield* second;
  });
  const generateOnce = Effect.fn("TextGeneration.generateOnce")(function* <A>(
    operation: TextGenerationOp,
    { modelSelection, cwd, projectId }: GenerationTarget,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
    refused: RecordedLimits,
    attempt: Attempt,
  ) {
    const automatic = modelSelection.quotaAwareAuto === true;
    let selection = modelSelection;
    const textGenerator = automatic
      ? undefined
      : yield* textGenerators.runner(selection.instanceId);
    // A review guide reaches a text generator only through a fallback; it needs an agent instead.
    const textGeneratorId = selection.instanceId;
    const textGeneratorCannotRun =
      textGenerator !== undefined && operation === "generateReviewGuide";
    if (textGenerator !== undefined && !textGeneratorCannotRun) {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instances = yield* registry.listInstances;
    const instanceById = new Map(instances.map((instance) => [instance.instanceId, instance]));
    const snapshots = yield* Option.isSome(providerRegistry)
      ? providerRegistry.value.getProviders
      : Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Could not read billing routing settings.",
            cause,
          }),
      ),
    );
    if (
      Option.isNone(providerRegistry) &&
      snapshots.some((provider) => provider.billingKind === "payPerUse")
    ) {
      return yield* new TextGenerationError({
        operation,
        detail: "Validated API credit account routing is unavailable.",
      });
    }
    const subscriptionIds = new Set(
      snapshots.filter(isSubscriptionAccount).map((provider) => provider.instanceId),
    );
    // As in chat routing, stored refusals hold only subscription accounts; this call's own hold any.
    const recordedLimits: RecordedLimits = new Map(
      [...(yield* readLimits(operation, now, snapshots))].filter(([instanceId]) =>
        subscriptionIds.has(instanceId),
      ),
    );
    for (const [instanceId, refusals] of refused) {
      recordedLimits.set(instanceId, [...(recordedLimits.get(instanceId) ?? []), ...refusals]);
    }
    const coversScope = runLiftsScope(snapshots);
    // A credit observation cannot undo a refusal from the call we are retrying.
    const outOfUsage = (provider: ServerProvider | undefined, model: string) =>
      provider !== undefined &&
      (refused
        .get(provider.instanceId)
        ?.some(
          (limit) =>
            limit.modelScope === undefined ||
            coversScope(provider.instanceId, limit.modelScope, model),
        ) ||
        (!hasUsableApiCredit(provider, now) &&
          (!hasAutomaticUsageRoom(provider, now, model) ||
            recordedLimitHolds(provider, recordedLimits, now, model))));
    const routingProject = projectId ?? ProjectId.make("text-generation");
    const accepts = (provider: ServerProvider, { model }: ModelSelection) =>
      instanceById.has(provider.instanceId) &&
      isProviderTextGenerationCapable(provider) &&
      provider.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !==
        false &&
      (operation !== "generateReviewGuide" ||
        instanceById.get(provider.instanceId)?.textGeneration.supportsInvestigation === true) &&
      !outOfUsage(provider, model);
    const cachedPick = Effect.fnUntraced(function* () {
      if (Option.isNone(quota)) return undefined;
      const availability = yield* quota.value
        .availability({
          planOnly: undefined,
          projectId: routingProject,
          cwd,
          workClass: "text",
          cachedOnly: true,
          background: true,
          accepts,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new TextGenerationError({
                operation,
                detail: "Could not read cached account availability for text generation.",
                cause,
              }),
          ),
        );
      return availability.kind === "ready" ? availability.selection : undefined;
    });
    const named = automatic
      ? undefined
      : snapshots.find((p) => p.instanceId === selection.instanceId);
    const activeRuns =
      named && isPayPerUseAccount(named) && Option.isSome(projections)
        ? yield* readActiveRunCounts(projections.value.getRunsUnderwayOn, snapshots, named.driver)
        : new Map<ProviderInstanceId, number>();
    const route = (candidate: ModelSelection) =>
      routeAccount({
        selection: candidate,
        settings,
        providers: snapshots,
        activeRuns,
        nowMs: now,
        projectId: routingProject,
        background: true,
        currentInstanceId: candidate.instanceId,
        recordedLimits,
        mcpSignInsNeeded: new Map(),
      });
    if (automatic) {
      const pick = yield* cachedPick();
      if (pick === undefined) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "Auto could not find an eligible text generation account in the cached usage data.",
          retryable: false,
        });
      }
      selection = pick;
    } else {
      selection = route(selection);
    }
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      textGeneratorCannotRun ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (!automatic && (unusable || outOfUsage(selected, selection.model))) {
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              isSubscriptionAccount(provider) &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              isProviderInstanceBackgroundAllowed(settings, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              accepts(provider, { instanceId, model })
            );
          },
          {
            defaultModelSelection: settings.defaultModelSelection,
          },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      const cached = yield* cachedPick().pipe(Effect.orElseSucceed(() => undefined));
      selection = cached ?? route(fallbackWhere(false) ?? fallbackWhere(true) ?? selection);
    }
    if (textGeneratorCannotRun && selection.instanceId === textGeneratorId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    const provider = snapshots.find((candidate) => candidate.instanceId === selection.instanceId);
    if (
      provider &&
      (!isProviderAvailable(provider) || provider.auth.status === "unauthenticated")
    ) {
      return yield* new TextGenerationError({
        operation,
        detail: "The selected provider account is unavailable or not authenticated.",
      });
    }
    if (provider && isMeteredAntigravity(provider)) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Automatic Gemini calls require a subscription. API-key usage can spend prepaid funds.",
        retryable: false,
      });
    }
    if (provider && outOfUsage(provider, selection.model)) {
      return yield* new TextGenerationError({
        operation,
        detail: "No provider account has usage available for text generation.",
      });
    }
    const planRefusals = recordedLimits
      .get(selection.instanceId)
      ?.filter((refusal) => !refusal.apiCredit && !refusal.authRefreshFailure);
    const planRefused =
      provider !== undefined &&
      planRefusals !== undefined &&
      recordedLimitHolds(
        provider,
        new Map([[selection.instanceId, planRefusals]]),
        now,
        selection.model,
      );
    const paid =
      provider !== undefined &&
      shouldUseClaudeApiCredits(provider, now, selection.model, planRefused);
    if (paid && Option.isNone(balances)) {
      return yield* new TextGenerationError({
        operation,
        detail: "API balance tracking is unavailable.",
      });
    }
    if (paid && Option.isSome(balances)) {
      yield* balances.value
        .assertAvailable(selection.instanceId)
        .pipe(
          Effect.mapError(
            (cause) => new TextGenerationError({ operation, detail: cause.message, cause }),
          ),
        );
    }
    return yield* installationGate.execute(
      selection.instanceId,
      Effect.gen(function* () {
        const instance = yield* resolveInstance(registry, operation, selection.instanceId);
        attempt.ran = {
          instanceId: selection.instanceId,
          subscription: subscriptionIds.has(selection.instanceId),
        };
        const services = yield* Effect.context<never>();
        const unknownCalls = (count: number) =>
          Array.from({ length: count }, () => unknownCallUsage(selection.model));
        // One writer per call: the usage the runner reported, else one unknown-count row per send the
        // provider accepted. A success proves one even from a runner that does not signal dispatch.
        const reported: Array<TextGenerationCallUsage> = [];
        let dispatched = 0;
        let written = 0;
        let settled: UsageOutcome | undefined;
        const generation = invoke(instance.textGeneration, selection).pipe(
          Effect.provideService(TextGenerationRequiresApiCredit, planRefused || paid),
        );
        const tracked = Option.isSome(balances)
          ? generation.pipe(Effect.provideService(ApiCreditBalance, balances.value))
          : generation;
        return yield* tracked.pipe(
          Effect.provideService(TextGenerationUsageSink, (calls) => {
            reported.push(...calls);
          }),
          Effect.provideService(TextGenerationOperations.OnDispatch, () => {
            dispatched += 1;
            if (settled === undefined || reported.length > 0 || dispatched <= written) return;
            // The provider accepted a send after the generation ended, so nothing awaits this row.
            written = dispatched;
            Effect.runForkWith(services)(
              recordUsage(operation, instance, unknownCalls(1), settled),
            );
          }),
          Effect.onExit((exit) => {
            settled = usageOutcome(exit);
            if (reported.length > 0) return recordUsage(operation, instance, reported, settled);
            written = Math.max(dispatched, Exit.isSuccess(exit) ? 1 : 0);
            return written === 0
              ? Effect.void
              : recordUsage(operation, instance, unknownCalls(written), settled);
          }),
        );
      }),
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate("generateCommitMessage", input, (service, modelSelection) =>
        service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate("generatePrContent", input, (service, modelSelection) =>
        service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate("generateBranchName", input, (service, modelSelection) =>
        service.generateBranchName({ ...input, modelSelection }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        { ...input, cwd: input.projectCwd },
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate("generateTranscriptionPostProcessing", input, (service, modelSelection) =>
        service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateManualStepReview: Effect.fn("TextGeneration.generateManualStepReview")(
      function (input) {
        return generate("generateManualStepReview", input, (service, modelSelection) =>
          service.generateManualStepReview({ ...input, modelSelection }),
        );
      },
    ),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate("generateThreadTitle", input, (textGeneration, modelSelection) =>
        Effect.gen(function* () {
          const linkedContext =
            input.linkedContext ??
            (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
              Effect.provideService(
                SourceControlProviderRegistry.SourceControlProviderRegistry,
                sourceControl,
              ),
            ));
          return yield* textGeneration.generateThreadTitle({
            ...input,
            linkedContext,
            modelSelection,
          });
        }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
  Layer.provide(Layer.merge(TextGenerationUsageRepository.layer, ProjectionStore.layer)),
);
