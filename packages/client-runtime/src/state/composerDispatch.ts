import { isClearComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";

import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

/** The ways a message can join a running turn, in the order menus offer them. */
export const ACTIVE_TURN_COMPOSER_ACTIONS = [
  "steer",
  "queue",
  "restart",
] as const satisfies ReadonlyArray<ActiveTurnComposerAction>;

/** Stop and send needs a provider that can stop and restart its turn; others steer instead. */
export function resolveActiveTurnDefault(input: {
  readonly preferred: ActiveTurnComposerAction;
  readonly canRestart: boolean;
}): ActiveTurnComposerAction {
  return input.preferred === "restart" && !input.canRestart ? "steer" : input.preferred;
}

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

interface ComposerCommandDraft {
  readonly text: string;
  readonly holdsOnlyText: boolean;
  readonly sideChat: boolean;
  readonly usageLimits: boolean;
  readonly codexFeedback: boolean;
  readonly freshSession: boolean;
}

/** A command the composer runs itself, named after the flag that offers it. */
export type LocalComposerCommand = Exclude<keyof ComposerCommandDraft, "text" | "holdsOnlyText">;

function localComposerCommand(input: ComposerCommandDraft): LocalComposerCommand | null {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return "sideChat";
  if (!input.holdsOnlyText) return null;
  if (input.usageLimits && isUsageLimitsCommand(input.text)) return "usageLimits";
  if (input.codexFeedback && parseCodexFeedbackCommand(input.text) !== null) return "codexFeedback";
  if (input.freshSession && isClearComposerCommand(input.text)) return "freshSession";
  return null;
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(input: ComposerCommandDraft): boolean {
  return localComposerCommand(input) !== null;
}

/** What a submit does while the machine is offline; only `queue` and `run` do anything. */
export type OfflineSubmit =
  /** Waits on this device and is sent once the machine is back. */
  | "queue"
  /** A command that needs no machine. */
  | "run"
  | "edit-needs-machine"
  | "command-needs-machine"
  /** Attachments and context are uploaded to the machine. */
  | "content-needs-machine"
  /** The start of a thread, an answer or an approval's redirect. */
  | "cannot-wait";

const LOCAL_COMMAND_OFFLINE: Record<LocalComposerCommand, OfflineSubmit> = {
  sideChat: "command-needs-machine",
  usageLimits: "run",
  codexFeedback: "command-needs-machine",
  freshSession: "run",
};

/** Decides what may wait offline, for the send itself and for the button that names it. */
export function resolveOfflineSubmit(
  input: ComposerCommandDraft & {
    readonly existingThread: boolean;
    readonly answersQuestion: boolean;
    readonly redirectsApproval: boolean;
    readonly editingQueuedMessage: boolean;
  },
): OfflineSubmit {
  if (input.answersQuestion) return "cannot-wait";
  // The queued message is on the machine; kept here, its new text would be a second message.
  if (input.editingQueuedMessage) return "edit-needs-machine";
  const command = localComposerCommand(input);
  if (command !== null) return LOCAL_COMMAND_OFFLINE[command];
  if (!input.existingThread || input.redirectsApproval) return "cannot-wait";
  return input.holdsOnlyText ? "queue" : "content-needs-machine";
}
