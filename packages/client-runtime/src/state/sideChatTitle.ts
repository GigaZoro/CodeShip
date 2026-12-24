import { msg, t } from "@t3tools/shared/i18n";
import { Atom } from "effect/reactivity";

/** The name a new side chat is saved with, whatever language the client that starts it uses. */
export const STORED_SIDE_CHAT_NAME = "Side chat";

interface NamedThread {
  readonly title: string;
  readonly lineage?: { readonly sideChat?: boolean | undefined };
}

/**
 * The title to show for a thread: a side chat nobody renamed reads in the UI language. Thread
 * records keep the stored name, because mobile switches language while they stay cached.
 */
export function threadDisplayTitle(thread: NamedThread, resolve: typeof t = t): string {
  return thread.lineage?.sideChat === true && thread.title === STORED_SIDE_CHAT_NAME
    ? resolve(msg("Side chat"))
    : thread.title;
}

/** Who sent a message from another thread; `sentTitle` names a thread this client has not loaded. */
export const threadSenderTitle = (thread: NamedThread | null, sentTitle?: string) =>
  (thread && threadDisplayTitle(thread).trim()) || sentTitle?.trim() || undefined;

/** Only what threadDisplayTitle reads, so a row that shows just a name ignores streaming updates. */
export const threadNameAtom = (threadAtom: Atom.Atom<NamedThread | null>) =>
  Atom.make((get): NamedThread | null => {
    const thread = get(threadAtom);
    return thread && { title: thread.title, lineage: { sideChat: thread.lineage?.sideChat } };
  }).pipe(
    Atom.withEquality(
      (left: NamedThread | null, right: NamedThread | null) =>
        left === right ||
        (left !== null &&
          right !== null &&
          left.title === right.title &&
          left.lineage?.sideChat === right.lineage?.sideChat),
    ),
  );
