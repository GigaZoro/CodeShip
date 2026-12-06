import * as Schema from "effect/Schema";
import { GitCompareArrowsIcon, ListChecksIcon } from "lucide-react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { t } from "~/i18n";

const COMPARE_MACHINES_KEY = "t3code:extensions:compare-machines";
const SHOW_IDENTICAL_KEY = "t3code:extensions:show-identical";

/**
 * On unless the person turned it off, so a first visit already shows drift. The server has no
 * read of another machine's MCP servers or plugins that leaves its providers alone, so those
 * lists are read only while the page is mounted and comparing is on.
 */
export function useCompareMachines() {
  return useLocalStorage(COMPARE_MACHINES_KEY, true, Schema.Boolean);
}

/** Opting out of the narrowed list is a per-viewer choice; the Skills tab keeps it in its address. */
export function useShowIdentical() {
  return useLocalStorage(SHOW_IDENTICAL_KEY, false, Schema.Boolean);
}

export function CompareMachinesToggle(props: {
  readonly pressed: boolean;
  readonly onPressedChange: (pressed: boolean) => void;
  readonly hint: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle
            size="sm"
            variant="outline"
            pressed={props.pressed}
            aria-label={t("Compare with other machines")}
            onPressedChange={props.onPressedChange}
          />
        }
      >
        <GitCompareArrowsIcon aria-hidden />
        <span className="max-sm:sr-only">{t("Compare")}</span>
      </TooltipTrigger>
      <TooltipPopup side="bottom">{props.hint}</TooltipPopup>
    </Tooltip>
  );
}

/** The count is part of the name, so a screen reader hears how many items differ. */
export function DifferencesOnlyToggle(props: {
  readonly pressed: boolean;
  readonly differing: number;
  readonly onPressedChange: (pressed: boolean) => void;
}) {
  const label = t("Differences only ({count})", { count: props.differing });
  return (
    <Toggle
      size="sm"
      variant="outline"
      pressed={props.pressed}
      disabled={props.differing === 0}
      onPressedChange={props.onPressedChange}
    >
      <ListChecksIcon aria-hidden />
      <span className="max-sm:sr-only">{label}</span>
    </Toggle>
  );
}

/**
 * One line that stands in for every identical item. It stays on screen at the same height
 * whether or not the list is narrowed, so toggling the filter does not move what is below it.
 * Only shown when something differs; with nothing to narrow to there is nothing to say.
 */
export function IdenticalItemsLine(props: {
  readonly hidden: number;
  readonly machines: number;
  readonly differing: number;
  readonly narrowed: boolean;
  readonly onChange: (narrowed: boolean) => void;
}) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-1 text-muted-foreground text-sm">
      <span className="min-w-0">
        {props.narrowed
          ? `${t("{count} identical hidden", { count: props.hidden })}. ${t(
              "Same on all {count} machines",
              { count: props.machines },
            )}.`
          : t("Showing identical items too.")}
      </span>
      <Button size="compact" variant="outline" onClick={() => props.onChange(!props.narrowed)}>
        {props.narrowed
          ? t("Show identical")
          : t("Differences only ({count})", { count: props.differing })}
      </Button>
    </div>
  );
}
