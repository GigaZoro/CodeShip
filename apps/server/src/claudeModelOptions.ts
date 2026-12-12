import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderOptionSelectionError } from "@t3tools/provider-core/server/failure";
import {
  CLAUDE_CODE_EFFORT_LEVELS,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
  resolvePromptInjectedEffort,
} from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeCatalogModel,
  resolveClaudeModelSlug,
  type ClaudeModelCatalog,
} from "./provider/ClaudeModelCatalog.ts";

const CLAUDE_CODE_MODEL_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);

export interface CompiledClaudeModelSelection {
  readonly apiModelId: string;
  readonly effort: string | undefined;
  readonly promptEffort: string | undefined;
  readonly settings: Readonly<Record<string, boolean>>;
  /** The alias of a custom model named like one, which Claude Code would otherwise expand. */
  readonly pinnedAlias: string | undefined;
  readonly queryIdentity: string;
}

/**
 * Verifies that an explicitly requested effort option is actually supported by the target Claude
 * model before a query is opened or a prompt is sent. Selections without an explicit effort remain
 * eligible without restriction.
 */
export function verifyClaudeModelSelection(
  selection: ModelSelection,
  catalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
): Effect.Effect<CompiledClaudeModelSelection, ProviderOptionSelectionError> {
  const rawEffort = getModelSelectionStringOptionValue(selection, "effort")?.trim();
  if (rawEffort && rawEffort.length > 0) {
    const catalogModel = resolveClaudeCatalogModel(catalog, selection.model);
    const capabilities = getClaudeCatalogModelCapabilities(catalog, selection.model);
    const descriptors = getProviderOptionDescriptors({ caps: capabilities });
    const effortDescriptor = descriptors.find(
      (candidate) => candidate.id === "effort" && candidate.type === "select",
    );
    const allowedValues =
      effortDescriptor?.type === "select"
        ? effortDescriptor.options.map((option) => option.id)
        : [];
    const effortMap = catalogModel?.runtime.effortMap;
    const mappedInCatalog =
      effortMap !== undefined && Object.prototype.hasOwnProperty.call(effortMap, rawEffort);
    const promptInjected = resolvePromptInjectedEffort(capabilities, rawEffort) !== null;
    const allowedOnUncatalogued =
      catalogModel === undefined && CLAUDE_CODE_EFFORT_LEVELS.includes(rawEffort);
    const legacyCarriedUltrathinkOnEffortlessModel =
      rawEffort === "ultrathink" &&
      effortDescriptor === undefined &&
      selection.quotaAwareAuto !== true;
    if (
      !allowedValues.includes(rawEffort) &&
      !mappedInCatalog &&
      !promptInjected &&
      !allowedOnUncatalogued &&
      !legacyCarriedUltrathinkOnEffortlessModel
    ) {
      return Effect.fail(
        new ProviderOptionSelectionError({
          model: selection.model,
          optionId: "effort",
          value: rawEffort,
          reason: "unsupported_value",
          ...(catalogModel === undefined ? {} : { catalogAdvertised: false }),
        }),
      );
    }
  }
  return Effect.succeed(compileClaudeModelSelection(selection, catalog));
}

export function compileClaudeModelSelection(
  selection: ModelSelection,
  catalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
): CompiledClaudeModelSelection {
  const capabilities = getClaudeCatalogModelCapabilities(catalog, selection.model);
  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: selection.options,
  });
  const supportsBoolean = (id: string) =>
    descriptors.some((descriptor) => descriptor.type === "boolean" && descriptor.id === id);
  const rawEffort = getModelSelectionStringOptionValue(selection, "effort");
  const resolvedEffort = resolveClaudeCatalogEffort(catalog, selection.model, rawEffort);
  const effort = normalizeClaudeCatalogEffort(catalog, resolvedEffort, selection.model);
  const fastMode = supportsBoolean("fastMode")
    ? (getModelSelectionBooleanOptionValue(selection, "fastMode") ?? false)
    : undefined;
  const inCatalog = resolveClaudeCatalogModel(catalog, selection.model) !== undefined;
  const thinking =
    !inCatalog || supportsBoolean("thinking")
      ? getModelSelectionBooleanOptionValue(selection, "thinking")
      : undefined;
  // The descriptor also carries the old Ultracode effort level, which the raw options do not.
  const ultracode = supportsBoolean("ultracode")
    ? descriptors.some(
        (descriptor) => descriptor.id === "ultracode" && descriptor.currentValue === true,
      )
    : undefined;
  const settings = {
    ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
    ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    ...(typeof ultracode === "boolean" ? { ultracode } : {}),
  };
  const apiModelId = resolveClaudeCatalogApiModelId(catalog, selection);
  const promptEffort = resolvePromptInjectedEffort(capabilities, rawEffort) ?? undefined;
  // An alias the catalog routes a built-in model to is Claude Code's own and is not pinned.
  const pinnedAlias =
    CLAUDE_CODE_MODEL_ALIASES.has(apiModelId) &&
    resolveClaudeModelSlug(catalog, selection.model) === apiModelId
      ? apiModelId
      : undefined;
  return {
    apiModelId,
    effort,
    promptEffort,
    settings,
    pinnedAlias,
    queryIdentity: JSON.stringify({
      apiModelId,
      effort: effort ?? null,
      settings,
      pinnedAlias: pinnedAlias ?? null,
    }),
  };
}

/**
 * Claude launch `--settings` with the selection's own fields laid over them. The selection alone
 * decides fastMode and ultracode, as a live switch to it does, so a launch value never outlives
 * a selection that turns either off.
 */
export function withClaudeSelectionSettings<
  Settings extends { readonly fastMode?: unknown; readonly ultracode?: unknown },
>(launchSettings: Settings, selection: CompiledClaudeModelSelection) {
  const { fastMode: _fastMode, ultracode: _ultracode, ...kept } = launchSettings;
  return { ...kept, ...selection.settings };
}
