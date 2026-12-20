import type { MessageId } from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import type { ChatMessage } from "../../types";
import { collectUserMessageBlobPreviewUrls } from "../ChatView.logic";

export interface OptimisticUserMessages {
  readonly messages: ChatMessage[];
  readonly sending: boolean;
  readonly handoff: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly previews: Set<string>;
}

// The view and each outstanding dispatch hold the same scoped atom. Navigating away can
// release the view without revoking a preview that the returning view still needs.
export const optimisticUserMessagesAtom = Atom.family((_routeThreadKey: string) =>
  Atom.writable(
    (get): OptimisticUserMessages => {
      const previews = new Set<string>();
      get.addFinalizer(() => {
        for (const url of previews) URL.revokeObjectURL(url);
      });
      return { messages: [], sending: false, handoff: {}, previews };
    },
    (context, state: OptimisticUserMessages) => context.setSelf(state),
  ),
);

// Event handlers need a synchronous lock. The composer subscribes to that same value,
// including while waiting for preparation or a resume with no message row yet.
export function createSendInFlight(routeThreadKey: string) {
  let release: (() => void) | undefined;
  return {
    get current() {
      return appAtomRegistry.get(optimisticUserMessagesAtom(routeThreadKey)).sending;
    },
    set current(sending: boolean) {
      const atom = optimisticUserMessagesAtom(routeThreadKey);
      if (sending) release ??= appAtomRegistry.mount(atom);
      appAtomRegistry.update(atom, (state) =>
        state.sending === sending ? state : { ...state, sending },
      );
      if (!sending) {
        release?.();
        release = undefined;
      }
    },
  };
}

function releasePreviews(state: OptimisticUserMessages, urls: ReadonlyArray<string>) {
  for (const url of urls) {
    if (state.previews.delete(url)) URL.revokeObjectURL(url);
  }
}

export function beginOptimisticMessage(routeThreadKey: string, message: ChatMessage) {
  const atom = optimisticUserMessagesAtom(routeThreadKey);
  appAtomRegistry.update(atom, (state) => {
    for (const url of collectUserMessageBlobPreviewUrls(message)) state.previews.add(url);
    return { ...state, messages: [...state.messages, message] };
  });

  // Only a server echo can retire this row while the send holds the atom. Check the
  // live projection too, in case the reply failed before the view committed the echo.
  return {
    acknowledged: () =>
      !appAtomRegistry
        .get(visibleOptimisticUserMessagesAtom(routeThreadKey))
        .messages.some((row) => row.id === message.id),
    discard: () => {
      appAtomRegistry.update(atom, (state) => {
        releasePreviews(state, collectUserMessageBlobPreviewUrls(message));
        return { ...state, messages: state.messages.filter((row) => row.id !== message.id) };
      });
    },
  };
}

export function reconcileOptimisticUserMessages(
  state: OptimisticUserMessages,
  acknowledgedIds: ReadonlySet<MessageId>,
): OptimisticUserMessages {
  if (!state.messages.some((message) => acknowledgedIds.has(message.id))) return state;
  const messages: ChatMessage[] = [];
  const handoff: Record<string, ReadonlyArray<string>> = { ...state.handoff };
  for (const message of state.messages) {
    if (!acknowledgedIds.has(message.id)) {
      messages.push(message);
      continue;
    }
    const previewUrls = collectUserMessageBlobPreviewUrls(message);
    if (previewUrls.length > 0) handoff[message.id] = previewUrls;
  }
  return { ...state, messages, handoff };
}

export function finishOptimisticHandoffs(routeThreadKey: string, loaded: ReadonlyArray<MessageId>) {
  appAtomRegistry.update(optimisticUserMessagesAtom(routeThreadKey), (state) => {
    const handoff = { ...state.handoff };
    for (const id of loaded) {
      const urls = handoff[id];
      if (!urls) continue;
      releasePreviews(state, urls);
      delete handoff[id];
    }
    return { ...state, handoff };
  });
}

// The incremental timeline compares its inputs by reference. Keep the reconciled rows
// stable across renders until React commits the server's copy.
export const visibleOptimisticUserMessagesAtom = Atom.family((routeThreadKey: string) => {
  const ref = parseScopedThreadKey(routeThreadKey);
  return Atom.make((get) => {
    const state = get(optimisticUserMessagesAtom(routeThreadKey));
    if (state.messages.length === 0 || !ref) return state;
    const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
    if (!projection) return state;
    const ids = new Set<MessageId>();
    for (const { item } of projection.visibleTurnItems) {
      if (item.type === "user_message") ids.add(item.messageId);
    }
    // A queued message can be acknowledged before it has a turn item.
    for (const message of projection.messages) {
      if (message.role === "user") ids.add(message.id);
    }
    return reconcileOptimisticUserMessages(state, ids);
  });
});

// Server asset URLs carry a signed token, so the error keeps only where the image was loaded from.
class ImagePreloadError extends Schema.TaggedError<ImagePreloadError>()("ImagePreloadError", {
  protocol: Schema.String,
  host: Schema.String,
}) {
  static fromUrl(url: string) {
    const parsed = parseUrl(url, globalThis.location?.href);
    return new ImagePreloadError({ protocol: parsed?.protocol ?? "", host: parsed?.host ?? "" });
  }
}

const preloadImage = Effect.fn("optimisticUserMessages.preloadImage")(function* (url: string) {
  yield* Effect.callback<void, ImagePreloadError>((resume) => {
    const image = new Image();
    image.addEventListener("load", () => resume(Effect.void), { once: true });
    image.addEventListener("error", () => resume(Effect.fail(ImagePreloadError.fromUrl(url))), {
      once: true,
    });
    image.src = url;
    return Effect.sync(() => {
      image.src = "";
    });
  });
});

// Preloads are independent so a change to one handoff does not restart the others.
const handoffPreloadAtom = Atom.family((key: string) => {
  const [serverUrls] = JSON.parse(key) as [string[], string[]];
  return Atom.make(
    typeof Image === "undefined"
      ? Effect.never
      : Effect.forEach(serverUrls, preloadImage, { concurrency: "unbounded", discard: true }),
  );
});

/**
 * The message ids, among `[messageId, serverUrls, blobUrls]` entries, whose server previews have
 * loaded. Each handoff preloads in its own atom, so a change to the set does not restart the rest.
 */
export const loadedHandoffMessageIdsAtom = Atom.family((key: string) => {
  const preloads = JSON.parse(key) as Array<[MessageId, string[], string[]]>;
  return Atom.make((get) =>
    preloads.flatMap(([messageId, serverUrls, blobUrls]) =>
      AsyncResult.isSuccess(get(handoffPreloadAtom(JSON.stringify([serverUrls, blobUrls]))))
        ? [messageId]
        : [],
    ),
  );
});
