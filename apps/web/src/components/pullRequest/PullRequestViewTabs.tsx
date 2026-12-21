import { t } from "~/i18n";
import { XIcon } from "lucide-react";

import { Button } from "../ui/button";
import {
  PULL_REQUEST_VIEW_OPTIONS,
  type PullRequestView,
  type PullRequestViewCounts,
} from "./pullRequestViews";

/**
 * The list's first control. Toggle buttons rather than a tablist: the views filter one list
 * instead of switching panels, and each button keeps its own tab stop and focus ring. The count
 * sits inside the button, so it is part of the accessible name and reads with the view.
 */
export function PullRequestViewTabs({
  view,
  counts,
  onView,
}: {
  view: PullRequestView;
  counts: PullRequestViewCounts;
  onView: (view: PullRequestView) => void;
}) {
  return (
    <div role="group" aria-label={t("Pull request views")} className="flex flex-wrap gap-1.5">
      {PULL_REQUEST_VIEW_OPTIONS.map((option) => (
        <Button
          key={option.value}
          size="sm"
          variant={view === option.value ? "outline" : "ghost-muted"}
          aria-pressed={view === option.value}
          onClick={() => onView(option.value)}
        >
          <span>{t(option.label)}</span>
          {/* A fixed digit width keeps the button from resizing as counts refresh. */}
          <span className="min-w-[2ch] text-center text-muted-foreground tabular-nums">
            {counts[option.value]}
          </span>
        </Button>
      ))}
    </div>
  );
}

export function PullRequestFilterChips<
  Chip extends { readonly key: string; readonly label: string },
>({ chips, onRemove }: { chips: ReadonlyArray<Chip>; onRemove: (chip: Chip) => void }) {
  if (chips.length === 0) return null;
  return (
    <ul
      aria-label={t("Active filters")}
      className="m-0 flex list-none flex-wrap gap-1.5 p-0 pointer-coarse:gap-y-5"
    >
      {chips.map((chip) => (
        <li key={chip.key} className="min-w-0 max-w-full">
          <Button
            size="xs"
            variant="outline"
            className="max-w-full"
            title={chip.label}
            aria-label={t("Remove filter {name}", { name: chip.label })}
            onClick={() => onRemove(chip)}
          >
            <span className="max-w-48 truncate">{chip.label}</span>
            <XIcon aria-hidden className="size-3" />
          </Button>
        </li>
      ))}
    </ul>
  );
}
