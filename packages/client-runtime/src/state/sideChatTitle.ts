import { msg, t } from "@t3tools/shared/i18n";

/** The name a new side chat is saved with, whatever language the client that starts it uses. */
export const STORED_SIDE_CHAT_NAME = "Side chat";

/**
 * The title to show for a thread: a side chat nobody renamed reads in the UI language. Thread
 * records keep the stored name, because mobile switches language while they stay cached.
 */
export function threadDisplayTitle(
  thread: {
    readonly title: string;
    readonly lineage?: { readonly sideChat?: boolean | undefined };
  },
  resolve: typeof t = t,
): string {
  return thread.lineage?.sideChat === true && thread.title === STORED_SIDE_CHAT_NAME
    ? resolve(msg("Side chat"))
    : thread.title;
}
