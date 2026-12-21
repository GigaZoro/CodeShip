import type { KeybindingCommand, RuntimeMode } from "@t3tools/contracts";

import { t } from "~/i18n";
import { runtimeModeConfig } from "./runtimeModeConfig";

/**
 * The choice controls the composer footer shows at rest, before any overflow. uiSlotLimits.test.ts
 * caps how many there are; the one run chip holds model, effort, speed and permissions.
 */
export const COMPOSER_RESTING_CONTROLS = ["run"] as const;

/**
 * Composer choice and action controls kept off the resting footer (inside the run chip, the
 * thread details card, or conditional shelves). Every entry stays reachable from the command
 * palette with its shortcut where one exists.
 */
export const COMPOSER_NON_RESTING_CONTROLS = [
  { id: "model", shortcutCommand: "modelPicker.toggle" },
  { id: "effort", shortcutCommand: "composer.effort" },
  { id: "mode", shortcutCommand: "composer.mode" },
  { id: "host", shortcutCommand: "composer.host" },
  { id: "workspace", shortcutCommand: "composer.workspace" },
  { id: "branch", shortcutCommand: "composer.branch" },
  { id: "previousWorktree", shortcutCommand: "composer.previousWorktree" },
  { id: "stash", shortcutCommand: "composer.stash" },
  { id: "dictation", shortcutCommand: "composer.dictation" },
] as const satisfies ReadonlyArray<{
  readonly id: string;
  readonly shortcutCommand?: KeybindingCommand;
}>;

export type ComposerNonRestingControlId = (typeof COMPOSER_NON_RESTING_CONTROLS)[number]["id"];

/** Modes that run without asking; the run chip names them even when they are the default. */
const RISKY_RUNTIME_MODES: ReadonlySet<RuntimeMode> = new Set(["full-access"]);

export type ComposerRunChipSegment =
  | { readonly kind: "mode"; readonly mode: RuntimeMode; readonly risky: boolean }
  | { readonly kind: "machine"; readonly label: string; readonly risky: true };

/**
 * What the composer's run chip adds after the model and effort: only choices that differ from
 * the defaults, plus anything that runs with more reach than the user may expect.
 */
export function resolveComposerRunChip(input: {
  readonly runtimeMode: RuntimeMode;
  readonly defaultRuntimeMode: RuntimeMode | undefined;
  /** The machine the turn runs on, when it is not this app's primary one. */
  readonly nonPrimaryMachineLabel: string | null;
}): { segments: ComposerRunChipSegment[]; accessibleDetail: string } {
  const segments: ComposerRunChipSegment[] = [];
  const risky = RISKY_RUNTIME_MODES.has(input.runtimeMode);
  if (risky || input.runtimeMode !== input.defaultRuntimeMode) {
    segments.push({ kind: "mode", mode: input.runtimeMode, risky });
  }
  if (input.nonPrimaryMachineLabel !== null) {
    segments.push({ kind: "machine", label: input.nonPrimaryMachineLabel, risky: true });
  }
  const details = [
    t("Permissions: {mode}", { mode: t(runtimeModeConfig[input.runtimeMode].label) }),
    ...(input.nonPrimaryMachineLabel !== null
      ? [t("Runs on {machine}", { machine: input.nonPrimaryMachineLabel })]
      : []),
  ];
  return { segments, accessibleDetail: details.join(", ") };
}
