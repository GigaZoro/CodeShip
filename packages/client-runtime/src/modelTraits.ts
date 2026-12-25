import { getFormattingLocale, msg, t, type Message } from "@t3tools/shared/i18n";
import {
  exhaustedUsageWindow,
  formatDuration,
  usageWindowLimitEnd,
} from "@t3tools/shared/usageLimits";
import {
  type AutoRouteDecision,
  type ServerProvider,
  PROVIDER_DISPLAY_NAMES,
  type ModelSelection,
  type ProviderOptionDescriptor,
  REASONING_EFFORT_OPTION_IDS,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  isClaudeUltrathinkPrompt,
} from "@t3tools/shared/model";

const REASONING_DESCRIPTOR_IDS: ReadonlySet<string> = new Set([
  ...REASONING_EFFORT_OPTION_IDS,
  "thinking",
]);

/** The model's reasoning control: a known effort id, or a select its agent marked as reasoning. */
export function isReasoningControl(descriptor: ProviderOptionDescriptor): boolean {
  return (
    (descriptor.type === "select" && descriptor.role === "reasoning") ||
    REASONING_DESCRIPTOR_IDS.has(descriptor.id)
  );
}

export function isReasoningSelect(
  descriptor: ProviderOptionDescriptor,
): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> {
  return descriptor.type === "select" && isReasoningControl(descriptor);
}

const AUTO_ROUTE_REASONS = {
  only_available: msg("Only available route"),
  ordinary_allowance: msg("Uses included allowance"),
  tools_available: msg("Required tools are available"),
  independent_review: msg("Chooses a different provider for independent review"),
  workflow_required: msg("Preserves allowance for required workflow rounds"),
  workflow_headroom: msg("Preserves allowance for cross-provider work"),
  available_capacity: msg("Checks an account whose weekly allowance has reset"),
  upcoming_reset: msg("Uses allowance before it resets"),
  depletion_balance: msg("Balances allowance across providers"),
  provider_rotation: msg("Rotates across available providers"),
} satisfies Record<AutoRouteDecision["reason"], Message>;

export function threadAutoRouteDecision(
  projection:
    | {
        readonly thread: { readonly autoRouteOwnerRunId?: string | undefined };
        readonly runs: readonly {
          readonly id: string;
          readonly autoRoute?: AutoRouteDecision | undefined;
        }[];
      }
    | null
    | undefined,
) {
  const ownerId = projection?.thread.autoRouteOwnerRunId;
  return ownerId ? projection?.runs.find((run) => run.id === ownerId)?.autoRoute : undefined;
}

function autoRouteProvider(decision: AutoRouteDecision, providers: readonly ServerProvider[]) {
  return providers.find(
    (entry) =>
      entry.instanceId === decision.selection.instanceId && entry.driver === decision.driver,
  );
}

/** The model Auto routed a run to, among the providers the client knows. */
export function autoRouteModel(
  decision: AutoRouteDecision,
  providers: readonly ServerProvider[],
): ServerProvider["models"][number] | undefined {
  return autoRouteProvider(decision, providers)?.models.find(
    (entry) => entry.slug === decision.selection.model,
  );
}

/** Why the account Auto chose cannot take a message now; Auto routes the next one again anyway. */
function autoRouteBlock(
  decision: AutoRouteDecision,
  provider: ServerProvider | undefined,
  nowMs: number,
): { readonly kind: "off" } | { readonly kind: "limited"; readonly untilMs: number } | undefined {
  if (provider === undefined) return undefined;
  if (!provider.enabled || provider.status === "disabled") return { kind: "off" };
  // Authorized credits, not plan usage, paid for this route.
  if (decision.onCredits || provider.usageLimits === undefined) return undefined;
  const window = exhaustedUsageWindow(provider, nowMs, decision.selection.model);
  return window === undefined
    ? undefined
    : { kind: "limited", untilMs: usageWindowLimitEnd(provider.usageLimits, window) };
}

/**
 * The composer's account of the last Auto decision. It describes a past run, so it says when the
 * decision was made and whether its account can still take work: Auto routes every message again.
 */
export function describeAutoRoute(
  decision: AutoRouteDecision,
  providers: readonly ServerProvider[],
  nowMs: number,
): string {
  const provider = autoRouteProvider(decision, providers);
  const model = provider?.models.find((entry) => entry.slug === decision.selection.model);
  const descriptor = model?.capabilities?.optionDescriptors?.find(isReasoningSelect);
  const option = decision.selection.options?.find(
    (o) => o.id === descriptor?.id || REASONING_EFFORT_OPTION_IDS.includes(o.id),
  );
  const advertised =
    descriptor?.id === option?.id
      ? descriptor?.options.find((choice) => choice.id === option?.value)?.label
      : undefined;
  const legacy =
    typeof option?.value === "string" &&
    /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/u.test(option.value)
      ? option.value
      : undefined;
  const level = decision.effort ?? advertised ?? legacy;
  const providerName = PROVIDER_DISPLAY_NAMES[decision.driver] ?? decision.driver;
  const route = [providerName, model?.name ?? decision.selection.model, level]
    .filter(Boolean)
    .join(" · ");
  const age = nowMs - Date.parse(decision.decidedAt);
  const chosen =
    age < 60_000
      ? t("Auto chose {route} (just now)", { route })
      : t("Auto chose {route} ({duration} ago)", { route, duration: formatDuration(age) });
  const block = autoRouteBlock(decision, provider, nowMs);
  if (block !== undefined) {
    // The reasons explain a choice that no longer applies; the warning is what matters now.
    const why =
      block.kind === "off"
        ? t("This {provider} account is turned off; the next message will be routed again", {
            provider: providerName,
          })
        : t(
            "This {provider} account is out of usage until {time}; the next message will be routed again",
            {
              provider: providerName,
              time: new Intl.DateTimeFormat(getFormattingLocale(), {
                dateStyle: "medium",
                timeStyle: "short",
              }).format(block.untilMs),
            },
          );
    return [chosen, why].join(" · ");
  }
  const detail = [
    chosen,
    decision.reason === "provider_rotation" && decision.comparisonUnavailable
      ? t("Rotates because available usage cannot yet be compared")
      : t(AUTO_ROUTE_REASONS[decision.reason]),
  ];
  if (decision.alternative && decision.alternative !== decision.driver) {
    const provider = PROVIDER_DISPLAY_NAMES[decision.alternative] ?? decision.alternative;
    const later =
      decision.alternativeResetsAt !== undefined
        ? Date.parse(decision.alternativeResetsAt) - Date.parse(decision.decidedAt)
        : 0;
    detail.push(
      later > 0
        ? t("Also considered {provider}, which resets {duration} after selection", {
            provider,
            duration: formatDuration(later),
          })
        : t("Also considered {provider}", { provider }),
    );
  }
  if (decision.poolScope) {
    const pool =
      decision.poolScope === "account"
        ? t("Account allowance")
        : decision.poolScope === "model"
          ? t("Model allowance")
          : t("Shared allowance");
    detail.push(
      decision.poolMinutes
        ? pool + " (" + formatDuration(decision.poolMinutes * 60_000) + ")"
        : pool,
    );
  }
  if (decision.onCredits) detail.push(t("Uses authorized credits"));
  if (
    (decision.protectedTurns ?? 0) > 0 &&
    decision.reason !== "workflow_required" &&
    decision.reason !== "workflow_headroom"
  )
    detail.push(t("Some capacity is reserved for upcoming work"));
  if (decision.resetsAt) {
    const delta = Date.parse(decision.resetsAt) - Date.parse(decision.decidedAt);
    const reset = new Intl.DateTimeFormat(getFormattingLocale(), {
      dateStyle: "medium",
      timeStyle: "long",
    }).format(Date.parse(decision.resetsAt));
    detail.push(
      delta > 0
        ? t("Reset {reset} ({duration} after selection)", {
            reset,
            duration: formatDuration(delta),
          })
        : t("Reset {reset}", { reset }),
    );
  }
  if (decision.observedAt) {
    const age = Date.parse(decision.decidedAt) - Date.parse(decision.observedAt);
    if (age >= 60_000)
      detail.push(t("Reading was {duration} old at selection", { duration: formatDuration(age) }));
  }
  if (decision.inventory !== "measured") {
    detail.push(decision.inventory === "partial" ? t("Partial quota reading") : t("Quota unknown"));
  }
  return detail.join(" · ");
}

export function replaceDescriptorCurrentValue(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  descriptorId: string,
  currentValue: string | boolean | undefined,
): ReadonlyArray<ProviderOptionDescriptor> {
  return descriptors.map((descriptor) =>
    descriptor.id !== descriptorId
      ? descriptor
      : descriptor.type === "boolean"
        ? {
            ...descriptor,
            ...(typeof currentValue === "boolean" ? { currentValue } : {}),
          }
        : {
            ...descriptor,
            ...(typeof currentValue === "string" ? { currentValue } : {}),
          },
  );
}

export function getDescriptorStringValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> | null,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | null {
  if (!descriptor) {
    return null;
  }
  const value = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return typeof value === "string" ? value : null;
}

// Prompt-injected levels such as Ultrathink still work when typed, but pickers do not offer them.
export function selectableProviderOptionChoices(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
) {
  return descriptor.options.filter(
    (option) => !descriptor.promptInjectedValues?.includes(option.id),
  );
}

export function getPromptControlledTraits(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  prompt: string,
  allowPromptInjectedEffort = true,
) {
  const primarySelectDescriptor =
    descriptors.find((descriptor) => descriptor.type === "select") ?? null;
  const ultrathinkPromptControlled =
    allowPromptInjectedEffort &&
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    isClaudeUltrathinkPrompt(prompt);
  const ultrathinkInBodyText =
    ultrathinkPromptControlled && isClaudeUltrathinkPrompt(prompt.replace(/^Ultrathink:\s*/i, ""));
  return { primarySelectDescriptor, ultrathinkPromptControlled, ultrathinkInBodyText };
}

export function getTraitSelectChange(
  selected: ReturnType<typeof getPromptControlledTraits> & {
    descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  },
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  prompt: string,
  value: string,
) {
  if (!value || descriptor.promptInjectedValues?.includes(value)) return null;
  const isPrimary = descriptor.id === selected.primarySelectDescriptor?.id;
  if (isPrimary && selected.ultrathinkInBodyText) return null;
  return {
    prompt:
      isPrimary && selected.ultrathinkPromptControlled
        ? prompt.replace(/^Ultrathink:\s*/i, "")
        : prompt,
    modelOptions: buildProviderOptionSelectionsFromDescriptors(
      replaceDescriptorCurrentValue(selected.descriptors, descriptor.id, value),
    ),
  };
}

function displaySpeedLabel(speedLabel: string): string {
  if (speedLabel === "Fast") return t("Fast");
  if (speedLabel === "Ultrafast") return t("Ultrafast");
  return speedLabel;
}

export function buildTraitsTriggerDisplay(
  input: {
    descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    primarySelectDescriptorId: string | null;
    ultrathinkPromptControlled: boolean;
    modelSelection?: ModelSelection | null;
    reportedModelSelection?: ModelSelection | null | undefined;
  },
  resolve: typeof t = t,
): {
  label: string;
  /** "Fast" or "Ultrafast" when a speed option is on. */
  speedLabel: string | null;
  ultracode: boolean;
} {
  let fastModeFallbackLabel: string | null = null;
  let speedLabel: string | null = null;
  let reasoningLabelIndex = -1;
  let ultracodeLabelIndex = -1;
  const labels: Array<string> = [];
  for (const descriptor of input.descriptors) {
    if (descriptor.id === "fastMode" && descriptor.type === "boolean") {
      speedLabel = descriptor.currentValue === true ? "Fast" : null;
      fastModeFallbackLabel = speedLabel === null ? t("Normal") : t("Fast");
      continue;
    }
    if (descriptor.id === "ultracode" && descriptor.type === "boolean") {
      if (descriptor.currentValue === true) {
        ultracodeLabelIndex = labels.length;
        labels.push(descriptor.label);
      }
      continue;
    }
    if (descriptor.id === "serviceTier" && descriptor.type === "select") {
      const currentValue = getProviderOptionCurrentValue(descriptor);
      const fastTier = descriptor.options.find(({ label }) => label === "Fast");
      const ultrafastTier = descriptor.options.find(({ label }) => label === "Ultrafast");
      if (
        ((fastTier || ultrafastTier) && currentValue === "default") ||
        (fastTier && currentValue === fastTier.id) ||
        (ultrafastTier && currentValue === ultrafastTier.id)
      ) {
        speedLabel =
          ultrafastTier && currentValue === ultrafastTier.id
            ? "Ultrafast"
            : fastTier && currentValue === fastTier.id
              ? "Fast"
              : null;
        fastModeFallbackLabel =
          descriptor.options.find(({ id }) => id === currentValue)?.label ?? resolve(msg("Normal"));
        continue;
      }
    }
    const label =
      input.ultrathinkPromptControlled && descriptor.id === input.primarySelectDescriptorId
        ? // oxlint-disable-next-line t3code/no-untranslated-text -- Ultrathink is the feature keyword, shown as written
          "Ultrathink"
        : descriptor.type === "boolean"
          ? descriptor.currentValue === true
            ? resolve(msg("{label} On"), { label: descriptor.label })
            : resolve(msg("{label} Off"), { label: descriptor.label })
          : (getProviderOptionCurrentLabel(
              descriptor,
              input.modelSelection,
              input.reportedModelSelection,
            ) ?? (descriptor.id === "thinking" ? descriptor.label : null));
    if (typeof label === "string" && label.length > 0) {
      if (reasoningLabelIndex === -1 && isReasoningSelect(descriptor)) {
        reasoningLabelIndex = labels.length;
      }
      labels.push(label);
    }
  }

  const ultracode = ultracodeLabelIndex >= 0;
  if (labels.length === 0 && fastModeFallbackLabel !== null) {
    return { label: fastModeFallbackLabel, speedLabel, ultracode };
  }
  if (speedLabel) {
    if (reasoningLabelIndex >= 0) {
      labels[reasoningLabelIndex] =
        `${labels[reasoningLabelIndex]} ${displaySpeedLabel(speedLabel)}`;
    } else {
      labels.push(displaySpeedLabel(speedLabel));
    }
  }
  return { label: labels.join(" · "), speedLabel, ultracode };
}
