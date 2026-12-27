import { t, tn } from "~/i18n";
import type { LinkedPrompt } from "@t3tools/shared/promptLinks";

import {
  adoptSavedComposerDraft,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";

import { toastManager } from "../ui/toast";

export function warnAboutHiddenCharacters(prompt: LinkedPrompt): void {
  if (prompt.hiddenCharacters === 0) return;
  toastManager.add({
    type: "warning",
    title: t("This prompt had hidden characters, it may be malicious"),
    description: tn(
      prompt.hiddenCharacters,
      "T3.CodeShip removed {count} hidden character. Read the prompt before you send it.",
      "T3.CodeShip removed {count} hidden characters. Read the prompt before you send it.",
    ),
    timeout: 0,
  });
}

/** Goes below a draft the target already has, so a link never costs the user their own text. */
export function placeLinkedPrompt(
  target: ComposerThreadTarget,
  prompt: LinkedPrompt,
  notes: ReadonlyArray<string> = [],
): void {
  warnAboutHiddenCharacters(prompt);
  adoptSavedComposerDraft(target);
  const { getComposerDraft, setPrompt } = useComposerDraftStore.getState();
  const draft = getComposerDraft(target)?.prompt.trimEnd() ?? "";
  const addition = `\n\n${prompt.text}`;
  const belowDraft = draft.length > 0 && draft !== prompt.text;
  // Opening the same link again adds nothing.
  if (!belowDraft) setPrompt(target, prompt.text);
  else if (!draft.endsWith(addition)) setPrompt(target, `${draft}${addition}`);
  toastManager.add({
    type: "info",
    title: t("Prompt added from a link"),
    description: [
      belowDraft
        ? t("It is below your draft. Read it before you send.")
        : t("Read it before you send."),
      ...notes,
    ].join(" "),
  });
}
