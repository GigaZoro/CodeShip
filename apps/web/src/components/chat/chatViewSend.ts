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
} from "../ChatView.logic";
import { waitForRevertedMessage } from "@t3tools/client-runtime/state/thread-rewind";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPreparedConnection } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { createSendInFlight } from "./optimisticUserMessages";
import { rewoundMessageDraft } from "./rewoundMessageDraft";

// Kept per route so a send in flight, and the multiple-model selections, survive
// ChatView remounting while the user navigates.
export const draftFanoutSelectionsAtom = Atom.family((_routeKey: string) =>
  Atom.make<ReadonlyArray<ModelSelection> | null>(null).pipe(Atom.keepAlive),
);
const draftSendStateByRouteKey = new Map<
  string,
  {
    readonly sendInFlight: { current: boolean };
    readonly uncertainSubmissions: { current: Map<string, ThreadId> };
  }
>();
export function draftSendState(routeKey: string) {
  let state = draftSendStateByRouteKey.get(routeKey);
  if (!state) {
    state = {
      sendInFlight: createSendInFlight(routeKey),
      uncertainSubmissions: { current: new Map() },
    };
    draftSendStateByRouteKey.set(routeKey, state);
  }
  return state;
}

/**
 * Starts one thread of a multiple-model send. A request that may have
 * reached the server before failing is remembered by `retryKey`, so sending
 * again cannot silently create a duplicate thread; its failure toast offers
 * to open that thread or to allow the retry.
 */
export async function startFanoutThread(input: {
  readonly retryKey: string;
  readonly model: string;
  readonly uncertainSubmissions: Map<string, ThreadId>;
  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly openThread: (threadId: ThreadId) => void;
}): Promise<boolean> {
  const { retryKey, uncertainSubmissions } = input;
  const uncertainThreadId = uncertainSubmissions.get(retryKey);
  const targetThreadId = uncertainThreadId ?? newThreadId();
  let requestMayHaveStarted = false;
  try {
    if (uncertainThreadId) {
      throw new Error(
        t(
          msg(
            "The previous request may have started. Open its thread to check before sending again.",
          ),
        ),
      );
    }
    requestMayHaveStarted = true;
    const result = await input.start(targetThreadId);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (wasBootstrapThreadDeleted(error) || wasBootstrapThreadNotCreated(error)) {
        requestMayHaveStarted = false;
      }
      throw error;
    }
    return true;
  } catch (error) {
    if (requestMayHaveStarted && !uncertainSubmissions.has(retryKey)) {
      uncertainSubmissions.set(retryKey, targetThreadId);
    }
    const retainedThreadId = uncertainSubmissions.get(retryKey);
    const failureToastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title: t("Could not start {model}", { model: input.model }),
        description: error instanceof Error ? error.message : t("Failed to send message."),
        ...(retainedThreadId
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
                          if (
                            confirmed &&
                            uncertainSubmissions.get(retryKey) === retainedThreadId
                          ) {
                            uncertainSubmissions.delete(retryKey);
                            toastManager.close(failureToastId);
                          }
                        },
                        () => undefined,
                      );
                  },
                },
              },
              actionProps: {
                children: t("Open thread"),
                onClick: () => input.openThread(retainedThreadId),
              },
            }
          : {}),
      }),
    );
    return false;
  }
}

/**
 * Reverts the thread to before `message` and puts that message, with everything it
 * carried, back in the composer draft, however late the rewind lands. Returns the restored
 * prompt, null when there is nothing to put back, or the error to show; on error the draft
 * is untouched.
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
  /** Gets the text to show, once, when the rewind is slow or its answer was lost. */
  readonly onDelay: (notice: string) => void;
}): Promise<
  | { readonly error: string; readonly prompt?: never }
  | { readonly error: null; readonly prompt: string | null }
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
    const unrestored = await waitForRevertedMessage({
      registry: appAtomRegistry,
      threadAtom: environmentThreadDetails.stateAtom(input.routeThreadRef),
      turnCount: input.turnCount,
      messageId: message.id,
      requestId: commandId,
      revert: () =>
        input.revertThreadCheckpoint({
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
        }),
      onDelay: input.onDelay,
    });
    if (unrestored === null) return { error: null, prompt: null };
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
    const current = store.getComposerDraft(draftTarget);
    const currentPrompt = current?.prompt ?? "";
    const restored = rewoundMessageDraft({ message, draft: current, threadId: input.threadId });
    store.setPrompt(
      draftTarget,
      restored.prompt.length === 0
        ? currentPrompt
        : currentPrompt.length > 0
          ? `${currentPrompt}\n\n${restored.prompt}`
          : restored.prompt,
    );
    // The restored prompt already carries the chips; these add only their records.
    const chipsPlaced = { appendReference: false };
    store.addTerminalContexts(draftTarget, restored.terminalContexts, chipsPlaced);
    for (const comment of restored.reviewComments)
      store.addReviewComment(draftTarget, comment, chipsPlaced);
    for (const annotation of restored.previewAnnotations)
      store.addPreviewAnnotation(draftTarget, annotation, chipsPlaced);
    store.addThreadContexts(draftTarget, restored.threadContexts, chipsPlaced);
    store.addEnvironmentContexts(draftTarget, restored.environmentContexts, chipsPlaced);
    if (restored.replyTo && !current?.replyTo) store.setReplyTo(draftTarget, restored.replyTo);
    const images: ComposerImageAttachment[] = [];
    const restoredFiles: ComposerFileAttachment[] = [];
    files.forEach((file, index) => {
      const sent = message.attachments![index]!;
      const attachment = {
        id: restored.attachmentIds[index]!,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      if (sent.type === "image") {
        images.push({
          ...attachment,
          type: "image",
          previewUrl: URL.createObjectURL(file),
          ...("source" in sent && sent.source ? { source: sent.source } : {}),
        });
      } else {
        restoredFiles.push({
          ...attachment,
          type: "file",
          ...(sent.type === "file" && "source" in sent && sent.source
            ? { source: sent.source }
            : {}),
        });
      }
    });
    store.addImages(draftTarget, images, { allowDuplicates: true });
    // The composer drops a file no chip points at, so one sent without a chip gets it here.
    store.addFiles(draftTarget, restoredFiles, { allowDuplicates: true, appendReference: true });
    return { error: null, prompt: store.getComposerDraft(draftTarget)?.prompt ?? "" };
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
