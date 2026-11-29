import {
  scheduledTaskPlacementOptions,
  sharedScheduledTaskPlacement,
} from "@t3tools/client-runtime/scheduled-task-pins";
import type { ScheduledTask, ScheduledTaskPlacement } from "@t3tools/contracts";

import { t } from "~/i18n";
import { MenuGroupLabel, MenuRadioGroup, MenuRadioItem } from "../ui/menu";

/** With several copies that disagree, nothing is checked and the menu says so. */
export function ScheduledTaskPlacementRadioGroup(props: {
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly onChange: (placement: ScheduledTaskPlacement) => void;
}) {
  const placement = sharedScheduledTaskPlacement(props.tasks);
  return (
    <MenuRadioGroup
      value={placement ?? ""}
      onValueChange={(value) => props.onChange(value as ScheduledTaskPlacement)}
    >
      {placement === null ? <MenuGroupLabel>{t("Machines differ")}</MenuGroupLabel> : null}
      {scheduledTaskPlacementOptions().map((option) => (
        <MenuRadioItem key={option.value} value={option.value}>
          {option.label}
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
}
