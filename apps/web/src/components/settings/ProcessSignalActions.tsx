import type { ServerProcessSignal } from "@t3tools/contracts";
import { EllipsisIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { t } from "~/i18n";

export function processSignalTarget(name: string, pid: number, machine: string) {
  return t("{name} (PID {pid}) · {machine}", { name, pid: String(pid), machine });
}

export function ProcessSignalActions({
  disabled,
  target,
  onSignal,
}: {
  disabled: boolean;
  target: string;
  onSignal: (signal: ServerProcessSignal) => void;
}) {
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled}
        render={<Button size="icon-xs" variant="ghost-muted" />}
        aria-label={t("Process actions for {target}", { target })}
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        <MenuGroup>
          <MenuGroupLabel className="break-words">{target}</MenuGroupLabel>
          <MenuItem disabled={disabled} onClick={() => onSignal("SIGINT")}>
            {t("Interrupt (SIGINT)")}
          </MenuItem>
          <MenuItem disabled={disabled} variant="destructive" onClick={() => onSignal("SIGKILL")}>
            {t("Force stop (SIGKILL)…")}
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
