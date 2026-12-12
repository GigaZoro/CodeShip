import type { ReactNode } from "react";

import { InlineStatusRow } from "./InlineStatusRow";
import { InlineButton } from "../ui/button";

export function ThreadStatusLine(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly actionLabel: string;
  readonly actionDisabled?: boolean;
  readonly onAction: () => void;
}) {
  return (
    <InlineStatusRow icon={props.icon} data-chat-thread-status-line="true">
      <span className="min-w-0 truncate">{props.label}</span>
      <span aria-hidden="true">·</span>
      <InlineButton disabled={props.actionDisabled} onClick={props.onAction}>
        {props.actionLabel}
      </InlineButton>
    </InlineStatusRow>
  );
}
