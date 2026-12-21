import type { ModelSelection, ProjectId, ServerProvider } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { t } from "~/i18n";
import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
}

export function newThreadModelOverride(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly lastPicked: ModelSelection | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly projectId: ProjectId | null;
  readonly now: number;
}) {
  if (input.settings.newThreadsUseLastModel && input.lastPicked) {
    return { reason: "lastPicked", selection: input.lastPicked } as const;
  }
  const { selection, fallback } = resolveNewThreadModelSelection({
    defaultSelection: input.defaultSelection,
    fallbackSelection: input.settings.fallbackModelSelection,
    providers: input.providers,
    settings: input.settings,
    projectId: input.projectId,
    now: input.now,
  });
  return fallback && selection ? ({ reason: "fallback", selection } as const) : null;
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
