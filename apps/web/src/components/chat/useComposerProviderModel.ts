import {
  type DraftId,
  deriveEffectiveComposerModelState,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import {
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  NO_PROVIDER_MODEL_SELECTION,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { type UnifiedSettings } from "@t3tools/contracts/settings";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import { resolveComposerProviderSelection } from "../ChatView.logic";

const NO_PROVIDER_MODELS: ServerProvider["models"] = [];

type ComposerModelInput = Omit<
  Parameters<typeof resolveComposerProviderSelection>[0],
  "entries"
> & {
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly activeProjectId: ProjectId | null;
  readonly threadModelSelection: ModelSelection | null | undefined;
  readonly projectModelSelection: ModelSelection | null | undefined;
  readonly threadStarted: boolean;
};

/**
 * The provider instances the composer offers, which one is selected, and the model and options
 * the draft resolves to on it. The draft store is read first so every derivation follows the only
 * hook here; in the composer body they would straddle its later hooks and lose their cache.
 */
export function useComposerProviderModel(
  input: ComposerModelInput & {
    readonly threadRef: ScopedThreadRef | DraftId;
    readonly promptInjectionState: ReturnType<typeof getComposerPromptInjectionState>;
  },
) {
  const draftModelState = useComposerDraftModelState(input.threadRef);
  const model = resolveComposerProviderModel(input, draftModelState);
  const composerProviderState = getComposerProviderState({
    provider: model.selectedProvider,
    model: model.selectedModel,
    models: model.selectedProviderModels,
    promptInjectionState: input.promptInjectionState,
    modelOptions: model.composerModelOptions?.[model.selectedInstanceId],
  });
  return { ...model, composerProviderState };
}

export function resolveComposerProviderModel(
  input: ComposerModelInput,
  draftModelState: ReturnType<typeof useComposerDraftModelState>,
) {
  const {
    providerStatuses,
    settings,
    activeProjectId,
    threadModelSelection,
    projectModelSelection,
    candidateInstanceIds,
    lockedProvider,
    lockedInstanceId,
    threadStarted,
  } = input;
  const providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry> = providerInstanceEntriesFor(
    providerStatuses,
    settings,
    activeProjectId,
  );
  const selection = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      draftModelSelectionApplies(draftModelState, threadStarted)
        ? draftModelState.activeProvider
        : null,
      ...candidateInstanceIds,
    ],
    lockedProvider,
    lockedInstanceId,
  });
  const selectedInstanceId =
    selection.selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
  const selectedProvider: ProviderDriverKind =
    selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection,
    projectModelSelection,
    settings,
  });
  const selectedProviderModels = selection.selectedProviderEntry?.models ?? NO_PROVIDER_MODELS;
  return {
    providerInstanceEntries,
    ...selection,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions: modelState.modelOptions,
    selectedModel: modelState.selectedModel,
    quotaAwareAutoSelection: modelState.quotaAwareAutoSelection,
  };
}

export function resolveComposerProviderAvailability(input: {
  readonly threadStarted: boolean;
  readonly multipleModelSelections?: ReadonlyArray<ModelSelection> | null;
  readonly quotaAwareAutoSelection: ModelSelection | null;
  readonly supportsQuotaAwareAuto: boolean;
  readonly selectedProviderEntry: ProviderInstanceEntry | undefined;
}) {
  const multiple = input.multipleModelSelections ?? null;
  const freshAuto =
    !input.threadStarted && multiple === null ? input.quotaAwareAutoSelection : null;
  const noProviderAvailable = freshAuto
    ? !input.supportsQuotaAwareAuto
    : input.selectedProviderEntry === undefined && multiple === null;
  return { freshAuto, noProviderAvailable };
}
