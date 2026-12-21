import { t } from "~/i18n";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { PinIcon, PinOffIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { resolveShortcutCommand } from "../keybindings";
import { reportShortcutRun } from "../shortcuts/commandRuns";

import { cn } from "~/lib/utils";
import { Button } from "./ui/button";

/**
 * Takes the thread pin shortcut, which pins the highlighted row in a project list: when the key
 * is that shortcut, stops it and counts the run, and the caller pins the row.
 */
export function takeProjectPinShortcut(
  event: KeyboardEvent,
  keybindings: ResolvedKeybindingsConfig,
): boolean {
  const command = resolveShortcutCommand(event.nativeEvent, keybindings, {
    platform: navigator.platform,
    context: { modelPickerOpen: false, editableFocus: true },
  });
  if (command !== "thread.pin") return false;
  event.preventDefault();
  event.stopPropagation();
  reportShortcutRun(event, command);
  return true;
}

/**
 * Pin toggle for a project row in a menu or list. A pinned project always shows its pin;
 * an unpinned one shows it only on the highlighted row. Keyboard users get a shortcut
 * from the list that hosts it, so the button stays out of the tab order.
 */
export function ProjectPinButton(props: {
  readonly name: string;
  readonly pinned: boolean;
  readonly onToggle: () => void;
  readonly shortcutLabel?: string | null;
}) {
  const action = props.pinned
    ? t("Unpin {name}", { name: props.name })
    : t("Pin {name}", { name: props.name });
  return (
    <span
      className={cn(
        "group/pin ml-auto flex",
        !props.pinned && "opacity-0 in-data-highlighted:opacity-100 pointer-coarse:opacity-100",
      )}
    >
      <Button
        size="icon-xs"
        variant="ghost-muted"
        tabIndex={-1}
        aria-hidden="true"
        title={
          props.shortcutLabel
            ? t("{action} ({shortcut})", { action, shortcut: props.shortcutLabel })
            : action
        }
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          props.onToggle();
        }}
      >
        {props.pinned ? (
          <>
            <PinIcon className="size-3.5 group-hover/pin:hidden" />
            <PinOffIcon className="hidden size-3.5 group-hover/pin:block" />
          </>
        ) : (
          <PinIcon className="size-3.5" />
        )}
      </Button>
    </span>
  );
}
