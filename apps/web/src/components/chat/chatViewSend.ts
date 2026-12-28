import { t, msg, tn } from "~/i18n";
import {
  CommandId,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
  type ThreadId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts";
import {
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
} from "@t3tools/client-runtime/errors";
import { Atom } from "effect/reactivity";

import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

import { readLocalApi } from "../../localApi";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
} from "../../lib/attachmentUploadQueue";
import { findRevertCheckpoint } from "../../session-logic";
import { type ChatMessage, DEFAULT_INTERACTION_MODE } from "../../types";
import { randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { newThreadId } from "~/lib/utils";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import {
  formatOutgoingPrompt,
  getAntigravitySendBlockReason,
  cloneComposerImageForRetry,
  type ComposerSendSnapshot,
  readFileAsDataUrl,
  prepareRevertedMessageAttachments,
  waitForRevertedMessage,
} from "../ChatView.logic";
import { readPreparedConnection } from "../../state/session";
import { recallComposerMessage } from "./composerPromptHistory";
import { sendFailureDescription } from "./composerSend.logic";
import { createSendInFlight } from "./optimisticUserMessages";

// Kept per route so a send in flight, and the multiple-model selections, survive
// ChatView remounting while the user navigates.
export const draftFanoutSelectionsAtom = Atom.family((_routeKey: string) =>
  Atom.make<ReadonlyArray<ModelSelection> | null>(null).pipe(Atom.keepAlive),
);
/** Launches that may have reached the server before failing, with why each one failed. */
type UncertainLaunches = Map<ThreadId, { readonly retryKey: string; readonly reason: string }>;
const draftSendStateByRouteKey = new Map<
  string,
  {
    readonly sendInFlight: { current: boolean };
    readonly uncertainLaunches: UncertainLaunches;
  }
>();
export function draftSendState(routeKey: string) {
  let state = draftSendStateByRouteKey.get(routeKey);
  if (!state) {
    state = {
      sendInFlight: createSendInFlight(routeKey),
      uncertainLaunches: new Map(),
    };
    draftSendStateByRouteKey.set(routeKey, state);
  }
  return state;
}

interface FanoutLaunch {
  /** The composer and model, so sending again finds the launches it could duplicate. */
  readonly retryKey: string;
  readonly model: string;
  readonly uncertainLaunches: UncertainLaunches;
  readonly openThread: (threadId: ThreadId) => void;
}

/**
 * Starts one thread of a multiple-model send. While an earlier launch with the same
 * `retryKey` may have started, sending again would silently create a duplicate thread, so
 * its notice offers to open that thread or to allow the retry instead.
 */
export async function startFanoutThread(
  input: FanoutLaunch & {
    readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;
  },
): Promise<boolean> {
  const { retryKey, uncertainLaunches } = input;
  const unresolved = [...uncertainLaunches].filter(([, launch]) => launch.retryKey === retryKey);
  if (unresolved.length > 0) {
    for (const [threadId, { reason }] of unresolved) {
      const guidance = t(
        "The previous request may have started. Open its thread to check before sending again.",
      );
      reportFanoutFailure(input, threadId, sendFailureDescription({ reason, guidance }));
    }
    return false;
  }
  const threadId = newThreadId();
  try {
    const result = await input.start(threadId);
    if (result._tag !== "Failure") return true;
    throw squashAtomCommandFailure(result);
  } catch (error) {
    const reason = error instanceof Error ? error.message : t("Failed to send message.");
    if (!wasBootstrapThreadDeleted(error) && !wasBootstrapThreadNotCreated(error)) {
      uncertainLaunches.set(threadId, { retryKey, reason });
    }
    reportFanoutFailure(input, threadId, reason);
    return false;
  }
}

function reportFanoutFailure(
  { model, uncertainLaunches, openThread }: FanoutLaunch,
  threadId: ThreadId,
  description: string,
) {
  const noticeId = toastManager.add(
    stackedThreadToast({
      id: `thread-not-started:${threadId}`,
      type: "error",
      title: t("Could not start {model}", { model }),
      description,
      ...(uncertainLaunches.has(threadId)
        ? {
            timeout: 0,
            data: {
              secondaryActionProps: {
                children: t("Allow retry"),
                onClick: () => {
                  void readLocalApi()
                    ?.dialogs.confirm(
                      t(
                        "The previous request may already be running. Check its thread first. Allow another send that could create a duplicate thread?",
                      ),
                    )
                    .then(
                      (confirmed) => {
                        if (confirmed && uncertainLaunches.delete(threadId)) {
                          toastManager.close(noticeId);
                        }
                      },
                      () => undefined,
                    );
                },
              },
            },
            actionProps: {
              children: t("Open thread"),
              onClick: () => openThread(threadId),
            },
          }
        : {}),
    }),
  );
}

/**
 * Reverts the thread to before `message` and puts that message's text, mentions
 * and attachments back in the composer draft. Returns the restored prompt, or the
 * error to show; on error the draft is untouched.
 */
export async function rewindToMessage(input: {
  readonly message: ChatMessage;
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly checkpoint: ReturnType<typeof findRevertCheckpoint>;
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly composerHasPendingAttachments: boolean;
  readonly createAssetUrl: Parameters<
    typeof prepareRevertedMessageAttachments
  >[0]["createAssetUrl"];
  readonly revertThreadCheckpoint: (value: {
    environmentId: EnvironmentId;
    input: {
      commandId: CommandId;
      threadId: ThreadId;
      turnCount: number;
      restoreFiles: boolean;
      checkpointId?: string;
      scopeId?: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<
  | { readonly error: string; readonly prompt?: never }
  | { readonly error: null; readonly prompt: string }
> {
  const { message, environmentId, draftTarget } = input;
  try {
    if (input.composerHasPendingAttachments) {
      throw new Error(t("Wait for attachments to finish preparing before rewinding."));
    }
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error(t("The environment is not connected."));
    const files = await prepareRevertedMessageAttachments({
      message,
      environmentId,
      httpBaseUrl: connection.httpBaseUrl,
      createAssetUrl: input.createAssetUrl,
    });
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(draftTarget);
    if (
      (draft?.images.length ?? 0) + (draft?.files.length ?? 0) + files.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      throw new Error(
        t("Make room for this message's attachments in the composer before rewinding."),
      );
    }
    const commandId = CommandId.make(randomUUID());
    const unrestored = await waitForRevertedMessage(
      input.routeThreadRef,
      input.turnCount,
      commandId,
      async () => {
        const result = await input.revertThreadCheckpoint({
          environmentId,
          input: {
            commandId,
            threadId: input.threadId,
            turnCount: input.turnCount,
            restoreFiles: input.restoreFiles,
            ...(input.checkpoint === undefined
              ? {}
              : { checkpointId: input.checkpoint.id, scopeId: input.checkpoint.scopeId }),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
    );
    if (unrestored.length > 0) {
      toastManager.add({
        type: "warning",
        title: t(msg("Some repositories were not rewound")),
        description: tn(
          unrestored.length,
          "{repositories} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.",
          "{repositories} had no snapshot from before these turns, so they keep the changes. Check the uncommitted changes there.",
          { repositories: unrestored.join(", ") },
        ),
      });
    }
    const currentPrompt = store.getComposerDraft(draftTarget)?.prompt ?? "";
    const { prompt: restoredPrompt, mentions } = recallComposerMessage(message);
    const nextPrompt =
      restoredPrompt.length === 0
        ? currentPrompt
        : currentPrompt.length > 0
          ? `${currentPrompt}\n\n${restoredPrompt}`
          : restoredPrompt;
    store.setPrompt(draftTarget, nextPrompt);
    // The restored prompt already carries the chips; these add only their records.
    store.addThreadContexts(draftTarget, mentions.threadContexts, { appendReference: false });
    store.addEnvironmentContexts(draftTarget, mentions.environmentContexts, {
      appendReference: false,
    });
    const images: ComposerImageAttachment[] = [];
    const restoredFiles: ComposerFileAttachment[] = [];
    files.forEach((file, index) => {
      const attachment = {
        id: randomUUID(),
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      if (message.attachments?.[index]?.type === "image") {
        images.push({ ...attachment, type: "image", previewUrl: URL.createObjectURL(file) });
      } else {
        restoredFiles.push({ ...attachment, type: "file" });
      }
    });
    store.addImages(draftTarget, images, { allowDuplicates: true });
    store.addFiles(draftTarget, restoredFiles, { allowDuplicates: true });
    return { error: null, prompt: nextPrompt };
  } catch (error) {
    return { error: error instanceof Error ? error.message : t("Failed to revert thread state.") };
  }
}

function withRestored<T>(
  existing: ReadonlyArray<T> | undefined,
  restored: ReadonlyArray<T>,
  key: (item: T) => string,
): T[] {
  const kept = existing ?? [];
  return [...kept, ...restored.filter((item) => !kept.some((other) => key(other) === key(item)))];
}

/**
 * Writes a failed send's composer contents back into its draft, after anything
 * typed since. Returns the restored images, which are fresh copies so their
 * preview URLs outlive the optimistic row that held the originals.
 */
export function restoreComposerDraft(
  draftTarget: ScopedThreadRef | DraftId,
  snapshot: ComposerSendSnapshot,
): ComposerImageAttachment[] {
  const store = useComposerDraftStore.getState();
  const current = store.getComposerDraft(draftTarget);
  const images = snapshot.images.map(cloneComposerImageForRetry);
  store.setPrompt(
    draftTarget,
    current?.prompt.trim() ? `${current.prompt}\n\n${snapshot.draftText}` : snapshot.draftText,
  );
  store.setReplyTo(draftTarget, current?.replyTo ?? snapshot.replyTo);
  store.addImages(draftTarget, images);
  store.addFiles(draftTarget, snapshot.files);
  store.setTerminalContexts(
    draftTarget,
    withRestored(current?.terminalContexts, snapshot.terminalContexts, (context) => context.id),
  );
  store.setPreviewAnnotations(
    draftTarget,
    withRestored(current?.previewAnnotations, snapshot.previewAnnotations, (entry) => entry.id),
  );
  store.setReviewComments(
    draftTarget,
    withRestored(current?.reviewComments, snapshot.reviewComments, (comment) => comment.id),
  );
  store.setThreadContexts(
    draftTarget,
    withRestored(current?.threadContexts, snapshot.threadContexts, (record) => record.contextId),
  );
  store.setEnvironmentContexts(
    draftTarget,
    withRestored(
      current?.environmentContexts,
      snapshot.environmentContexts,
      (record) => record.contextId,
    ),
  );
  return images;
}

export interface MultipleModelTarget {
  readonly selection: ModelSelection;
  readonly text: string;
}

/**
 * The thread each selected model starts for a multiple-model send, in
 * selection order, or why that model cannot take the message.
 */
export function resolveMultipleModelTargets(input: {
  readonly selections: ReadonlyArray<ModelSelection>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly messageText: string;
}): Array<MultipleModelTarget | { readonly error: string }> {
  const { messageText } = input;
  return input.selections.map((selection) => {
    const provider = input.providerInstanceEntries.find(
      (entry) => entry.instanceId === selection.instanceId,
    );
    if (!provider?.enabled || !provider.isAvailable || provider.status !== "ready") {
      return { error: t(msg("Provider for {model} is unavailable."), { model: selection.model }) };
    }
    const providerBlockReason = getAntigravitySendBlockReason(provider.snapshot, selection.model);
    if (providerBlockReason) return { error: providerBlockReason };
    const providerState = getComposerProviderState({
      provider: provider.driverKind,
      model: selection.model,
      models: provider.models,
      modelOptions: selection.options,
      promptInjectionState: getComposerPromptInjectionState(messageText),
    });
    return {
      selection: createModelSelection(
        selection.instanceId,
        selection.model,
        providerState.modelOptionsForDispatch,
      ),
      text: formatOutgoingPrompt({
        provider: provider.driverKind,
        model: selection.model,
        models: provider.models,
        effort: providerState.promptEffort,
        text: messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      }),
      interactionMode: DEFAULT_INTERACTION_MODE,
    };
  });
}

/**
 * The attachments a turn sends: the server's upload records when it takes uploads, otherwise
 * images inlined as data URLs. Waits for in-flight uploads; rejects when one cannot go out.
 */
export function prepareTurnAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly usesAttachmentUploads: boolean;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const { environmentId, usesAttachmentUploads, draftTarget } = input;
  return Promise.all(
    input.attachments.map(async (attachment) => {
      if (usesAttachmentUploads) {
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: [attachment],
          draftTarget,
        });
        const uploaded = getUploadedAttachments({ environmentId, images: [attachment] })?.[0];
        if (!uploaded) {
          throw new Error(
            t("Attachment '{name}' did not finish uploading.", { name: attachment.name }),
          );
        }
        return uploaded;
      }
      if (attachment.type !== "image") {
        throw new Error(t("This server does not support file attachments."));
      }
      return {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        dataUrl: await readFileAsDataUrl(attachment.file),
        ...(attachment.source ? { source: attachment.source } : {}),
      };
    }),
  );
}
