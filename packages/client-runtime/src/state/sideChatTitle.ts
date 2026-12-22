import { t } from "@t3tools/shared/i18n";

/** The name a new side chat is saved with, whatever language the client that starts it uses. */
export const STORED_SIDE_CHAT_NAME = "Side chat";

/** A side chat nobody renamed reads in the UI language. */
export function sideChatDisplayTitle(title: string): string {
  return title === STORED_SIDE_CHAT_NAME ? t("Side chat") : title;
}
