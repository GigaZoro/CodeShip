import { t } from "~/i18n";
import { MessageSquareIcon, WrenchIcon } from "lucide-react";

import { Button } from "../ui/button";
import { threadOwnsPrimaryAction, type PullRequestActionState } from "./pullRequestViews";

/**
 * The header's primary control for the two needs-action states the header had no control for.
 * Conflicts and merging already have theirs (`PullRequestPrimaryAction`), so they render nothing
 * here and the header never shows two prominent buttons for one state.
 */
export function PullRequestNeedsActionButton({
  state,
  handoff,
  canFix,
  linkedThreadCount,
  onFix,
  onOpenLinkedThread,
}: {
  state: PullRequestActionState | null;
  handoff: string | null;
  canFix: boolean;
  linkedThreadCount: number;
  onFix: () => void;
  onOpenLinkedThread: () => void;
}) {
  if (!threadOwnsPrimaryAction(state)) return null;
  const preparing = handoff === "findings";
  if (state === "changes-requested" && linkedThreadCount > 0) {
    return (
      <Button
        size="xs"
        variant="default"
        onClick={onOpenLinkedThread}
        aria-label={t("Open linked thread")}
      >
        <MessageSquareIcon aria-hidden className="size-3.5" />
        <span className="@max-[30rem]/pr-header:hidden">{t("Open linked thread")}</span>
      </Button>
    );
  }
  const label = preparing
    ? t("Preparing...")
    : state === "failing-checks"
      ? t("Fix checks in a thread")
      : t("Address feedback in a thread");
  return (
    <Button
      size="xs"
      variant="default"
      disabled={handoff !== null || !canFix}
      onClick={onFix}
      aria-label={label}
    >
      <WrenchIcon aria-hidden className="size-3.5" />
      <span className="@max-[30rem]/pr-header:hidden">{label}</span>
    </Button>
  );
}
