import { FINDING_TEXT } from "@t3tools/client-runtime/monitoring-text";
import { WrenchIcon } from "lucide-react";

import type { MonitoringFixChat } from "../../state/monitoring";
import { Button } from "../ui/button";
import { t } from "~/i18n";

/** Starts a chat that traces a weak point to its root cause and fixes it. */
export function MonitoringFixChatButton({ fixChat }: { readonly fixChat: MonitoringFixChat }) {
  if (!fixChat.available) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      // A disabled button drops keyboard focus; `start` already ignores a press while pending.
      aria-disabled={fixChat.pending}
      // Every weak point has this button, so its name says which one it fixes.
      aria-label={
        fixChat.pending
          ? undefined
          : t("Fix root cause: {weakPoint}", { weakPoint: t(FINDING_TEXT[fixChat.code].title) })
      }
      onClick={fixChat.start}
    >
      <WrenchIcon aria-hidden />
      {fixChat.pending ? t("Starting chat…") : t("Fix root cause")}
    </Button>
  );
}

/** Why the last start failed. Started fix chats appear in the persistent Fix chats section. */
export function MonitoringFixChatStatus({ fixChat }: { readonly fixChat: MonitoringFixChat }) {
  if (fixChat.failure === null) return null;
  return (
    <p role="alert" className="text-xs text-destructive-foreground">
      {fixChat.failure}
    </p>
  );
}
