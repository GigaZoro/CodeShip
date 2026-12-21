import type {
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { t } from "~/i18n";
import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  resolveComposerProviderAvailability,
  resolveComposerProviderModel,
} from "../chat/useComposerProviderModel";

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
}

export function newThreadModelOverride(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly lastPicked: ModelSelection | null;
  readonly modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly projectId: ProjectId | null;
  readonly supportsQuotaAwareAuto: boolean;
  readonly now: number;
}) {
  const { selection, fallback } = resolveNewThreadModelSelection({
    defaultSelection:
      input.defaultSelection ??
      resolveProjectDefaultProviderModelSelection(input.providers, input.settings, input.projectId),
    fallbackSelection: input.settings.fallbackModelSelection,
    providers: input.providers,
    settings: input.settings,
    projectId: input.projectId,
    now: input.now,
  });
  const pick = input.lastPicked;
  if (input.settings.newThreadsUseLastModel && pick) {
    // A fresh draft copies picks for every provider. Switching machines can activate a different one.
    const base = fallback ? selection : input.defaultSelection;
    const modelSelectionByProvider =
      input.modelSelectionByProvider[pick.instanceId] !== undefined
        ? input.modelSelectionByProvider
        : { ...input.modelSelectionByProvider, [pick.instanceId]: pick };
    const composer = resolveComposerProviderModel(
      {
        providerStatuses: input.providers,
        settings: input.settings,
        activeProjectId: input.projectId,
        threadModelSelection: base,
        projectModelSelection: base,
        threadStarted: false,
        candidateInstanceIds: [base?.instanceId],
        lockedProvider: null,
        lockedInstanceId: null,
      },
      {
        activeProvider: pick.instanceId,
        modelSelectionByProvider,
        modelSelectionExplicit: false,
      },
    );
    const { freshAuto, noProviderAvailable } = resolveComposerProviderAvailability({
      threadStarted: false,
      quotaAwareAutoSelection: composer.quotaAwareAutoSelection,
      supportsQuotaAwareAuto: input.supportsQuotaAwareAuto,
      selectedProviderEntry: composer.selectedProviderEntry,
    });
    if (noProviderAvailable) {
      return { reason: "unavailable", selection: null } as const;
    }
    if (freshAuto) {
      return { reason: "lastPicked", selection: freshAuto } as const;
    }
    const entry = composer.selectedProviderEntry;
    if (!entry || !composer.selectedModel)
      return { reason: "unavailable", selection: null } as const;
    const model = composer.selectedModel;
    const current = { instanceId: entry.instanceId, model };
    if (!resolveSelectableModel(entry.driverKind, model, entry.models)) {
      return { reason: "unlisted", selection: current } as const;
    }
    return entry.instanceId === pick.instanceId &&
      resolveSelectableModel(entry.driverKind, pick.model, entry.models) === model
      ? ({ reason: "lastPicked", selection: pick } as const)
      : ({ reason: "substitute", selection: current } as const);
  }
  if (!fallback || !selection) return null;
  if (selection.quotaAwareAuto && !input.supportsQuotaAwareAuto) return null;
  return { reason: "fallback", selection } as const;
}

export function newThreadModelLabel(
  selection: ModelSelection,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): string {
  if (selection.quotaAwareAuto) return t("Auto");
  const provider = entries.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider) return selection.model;
  const slug = resolveSelectableModel(provider.driverKind, selection.model, provider.models);
  const model = provider.models.find((entry) => entry.slug === slug);
  return model ? [provider.displayName, model.name].join(" · ") : selection.model;
}

export function resolveDefaultModelSettingsPresentation(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly projectId: ProjectId | null;
}): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  if (saved === null) {
    const automatic = resolveProjectDefaultProviderModelSelection(
      input.providers,
      input.settings,
      input.projectId,
    );
    return {
      selection: automatic
        ? resolveEffectiveDefaultModelSelection(input.settings, input.providers, automatic)
        : null,
      providerNote: null,
    };
  }
  if (saved.quotaAwareAuto === true) {
    return { selection: saved, providerNote: null };
  }

  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    return { selection: saved, providerNote: providerNote(savedEntry) };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
  };
}

function providerNote(entry: ProviderInstanceEntry | undefined): string {
  if (!entry) return t("This provider is not available on this environment.");
  if (!entry.enabled) return t("{name} is turned off.", { name: entry.displayName });
  return t("{name} is unavailable.", { name: entry.displayName });
}
