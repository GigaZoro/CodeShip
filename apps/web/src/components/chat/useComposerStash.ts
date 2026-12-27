import { t, msg, tn } from "~/i18n";
import type { ChatComposerProps } from "./ChatComposer";
import {
  type ComposerContextRecord,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type PreviewAnnotationPayload,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type PersistedComposerFileAttachment,
  type PersistedComposerImageAttachment,
  composerFileDedupKey,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  composerTargetKey,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import {
  MAX_STASH_ENTRIES,
  type PromptStashEntry,
  partitionStashAttachments,
  usePromptStashStore,
} from "../../promptStashStore";
import { type ReviewCommentContext } from "../../reviewCommentContext";
import { collapseExpandedComposerCursor } from "../../composer-logic";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { compressImageForStash } from "../../lib/imageCompression";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "~/lib/composerContextReferences";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";
import {
  isResponseContextRecord,
  previewAnnotationContextRecord,
  reviewCommentContextRecord,
  terminalContextRecord,
} from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
import {
  readAttachmentUpload,
  releaseAttachmentUpload,
  releasePersistedAttachmentUpload,
  verifyStashedAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { remainingComposerAttachmentSlots } from "./composerThreadImport";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { resizeSnapShotSource } from "../../lib/snapShotSource";
import { registerCommands } from "../../shortcuts/dispatcher";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { toastManager } from "../ui/toast";
import type { useComposerTriggerState } from "./useComposerTriggerState";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  use,
  useEffect,
  useRef,
  useState,
} from "react";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { useStableCallback } from "../../hooks/useStableCallback";

/** What the answer to the agent's open question can take from a stashed prompt. */
interface OpenAnswer {
  readonly takesText: boolean;
  readonly takesThreads: boolean;
  readonly takesAttachments: boolean;
}

/** Terminal output, review comments, machines and replies would be lost in an answer. */
function fitsInAnswer(entry: PromptStashEntry, answer: OpenAnswer): boolean {
  const hasAttachments = entry.attachments.length > 0 || (entry.files?.length ?? 0) > 0;
  return (
    answer.takesText &&
    (!hasAttachments || answer.takesAttachments) &&
    (entry.records ?? []).every((record) => record.kind === "thread" && answer.takesThreads)
  );
}

/** An answer's attachments sit beside its text, so their chips go. */
function withoutAttachmentChips(prompt: string): string {
  return collectComposerContextReferences(prompt)
    .filter((reference) => reference.kind === "image" || reference.kind === "file")
    .reduce(
      (text, reference) => removeInlineContextReference(text, reference.contextId).prompt,
      prompt,
    );
}

/**
 * The prompt stash: saving the draft aside, restoring or deleting an entry, the badge pulse,
 * and the stash shortcut. Its state lives here so the composer body only wires it up.
 */
export function useComposerStash(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly promptRef: ChatComposerProps["promptRef"];
  readonly readAttachmentDraft: () => Pick<ComposerThreadDraftState, "images" | "files">;
  readonly readTerminalContexts: () => ComposerThreadDraftState["terminalContexts"];
  readonly routeThreadRef: ChatComposerProps["routeThreadRef"];
  readonly projectSelectionRequired: boolean;
  /** Set while a question owns the message box: `promptRef` then holds its answer, not the draft. */
  readonly openAnswer: OpenAnswer | null;
  readonly prompt: string;
  readonly composerMenuOpen: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly composerPreviewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly composerReviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly composerThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly attachmentTargetKey: string;
  readonly isComposerDraftTargetOpen: (targetKey: string) => boolean;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly isRevertingCheckpoint: () => boolean;
  /** These four act on what the message box shows: the open answer, or else the thread draft. */
  readonly applyPromptReplacement: (start: number, end: number, text: string) => boolean;
  readonly addComposerImagesToDraft: (images: ComposerImageAttachment[]) => unknown;
  readonly addComposerFilesToDraft: (files: ComposerFileAttachment[]) => unknown;
  readonly countReservedAttachments: () => number;
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: ReturnType<typeof useComposerTriggerState>["setTrigger"];
  readonly importContextRecords: (
    records: ReadonlyArray<ComposerContextRecord>,
    sourceEnvironmentId: EnvironmentId | null,
  ) => ReadonlyMap<string, string>;
  readonly expandMobileComposer: () => void;
}) {
  const {
    environmentId,
    composerDraftTarget,
    promptRef,
    readAttachmentDraft,
    readTerminalContexts,
    routeThreadRef,
    projectSelectionRequired,
    openAnswer,
    prompt,
    composerMenuOpen,
    isComposerCollapsedMobile,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    attachmentTargetKey,
    isComposerDraftTargetOpen,
    composerEditorRef,
    isRevertingCheckpoint,
    applyPromptReplacement,
    addComposerImagesToDraft,
    addComposerFilesToDraft,
    countReservedAttachments,
    setComposerCursor,
    setComposerTrigger,
    importContextRecords,
    expandMobileComposer,
  } = input;
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setComposerDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const removeComposerDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.removePreviewAnnotation,
  );
  const removeComposerDraftReviewComment = useComposerDraftStore(
    (store) => store.removeReviewComment,
  );
  const clearComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.clearTerminalContexts,
  );
  const clearComposerDraftPromptAndImages = useComposerDraftStore(
    (store) => store.clearComposerPromptAndImages,
  );
  const setComposerDraftThreadContexts = useComposerDraftStore((store) => store.setThreadContexts);
  const setComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.setEnvironmentContexts,
  );
  const [isStashMenuOpen, setIsStashMenuOpen] = useState(false);
  // Each stash bumps the key; the badge replays its one-shot pulse animation per key.
  const [stashPulseKey, setStashPulseKey] = useState(0);
  const stashInFlightRef = useRef<Set<string>>(new Set());

  const stashQueue = usePromptStashStore((state) => state.entries);
  const stashEntryToQueue = usePromptStashStore((state) => state.stashEntry);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);
  const finalizeStashEntryImages = usePromptStashStore((state) => state.finalizeEntryImages);

  const pulseStashBadge = () => {
    setStashPulseKey((key) => key + 1);
  };

  const refuseInAnswer = (menuEntry: PromptStashEntry) => {
    if (openAnswer === null || fitsInAnswer(menuEntry, openAnswer)) return false;
    toastManager.add({
      type: "error",
      title: t("This prompt can't go in the answer"),
      description: t("It stays in the stash. Restore it after you answer the question."),
      data: { source: "user-action" },
    });
    return true;
  };

  const restoreVerifiedEntry = (
    menuEntry: PromptStashEntry,
    requestedTargetKey: string,
    expiredAttachmentIds: ReadonlySet<string>,
  ) => {
    // A thread switch during the verify await would mix the new thread's
    // prompt with this invocation's captured target. Nothing was taken yet,
    // so abort and leave the entry restorable where the user now is.
    if (
      isRevertingCheckpoint() ||
      !isComposerDraftTargetOpen(requestedTargetKey) ||
      refuseInAnswer(menuEntry)
    ) {
      return;
    }

    const { entry, durable } = takeStashEntry(menuEntry.id);
    if (!entry) return;
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: t("Restored prompt may reappear in the stash"),
        description: t(
          "Browser storage rejected the update, so this entry could still be there after a reload.",
        ),
        data: { hideCopyButton: true },
      });
    }

    const rewrittenContextIds = entry.records
      ? importContextRecords(entry.records, null)
      : new Map<string, string>();
    // A reply only makes sense in the thread that holds the response, and one already pending wins.
    const stashedReply = entry.records?.find(isResponseContextRecord);
    if (
      stashedReply &&
      !getComposerDraft(composerDraftTarget)?.replyTo &&
      typeof composerDraftTarget !== "string" &&
      stashedReply.citation.threadId === composerDraftTarget.threadId &&
      stashedReply.citation.environmentId === composerDraftTarget.environmentId
    ) {
      setComposerDraftReplyTo(composerDraftTarget, stashedReply);
    }
    const entryPrompt = openAnswer === null ? entry.prompt : withoutAttachmentChips(entry.prompt);
    const restoredPrompt = replaceComposerContextReferences(entryPrompt, (reference) => {
      const contextId = rewrittenContextIds.get(reference.contextId);
      return contextId
        ? formatInlineContextReference({
            ...reference,
            contextId,
            kind: reference.kind === "element" ? "preview-annotation" : reference.kind,
          })
        : reference.source;
    });
    const currentPrompt = promptRef.current;
    const nextPrompt =
      restoredPrompt.length === 0
        ? currentPrompt
        : currentPrompt.trim().length
          ? `${currentPrompt.replace(/\s+$/, "")}\n\n${restoredPrompt}`
          : restoredPrompt;
    let promptChanged = nextPrompt !== currentPrompt;
    if (promptChanged) {
      applyPromptReplacement(0, currentPrompt.length, nextPrompt);
      setComposerTrigger(null);
    }

    let unrestoredFileNames: string[] = [];
    const expiredFileNames: string[] = [];
    const stashedFiles = entry.files ?? [];
    if (stashedFiles.length > 0) {
      const composerFilesNow = readAttachmentDraft().files;
      const existingFileIds = new Set(composerFilesNow.map((file) => file.id));
      const retainedUploadIds = new Set(
        composerFilesNow.flatMap((file) =>
          file.uploadedAttachmentId ? [file.uploadedAttachmentId] : [],
        ),
      );
      const existingFileKeys = new Set(composerFilesNow.map(composerFileDedupKey));
      const reattachMarkers = composerFilesNow.filter(composerFileNeedsReattach);
      const restoredMarkerIds = new Set<string>();
      const duplicateFiles: PersistedComposerFileAttachment[] = [];
      const markerReplacements: ComposerFileAttachment[] = [];
      const appendedFiles: ComposerFileAttachment[] = [];
      for (const file of stashedFiles) {
        const expired = expiredAttachmentIds.has(file.attachmentId);
        const key = composerFileDedupKey(file);
        const restored: ComposerFileAttachment = {
          type: "file",
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          file: null,
          ...(file.source ? { source: file.source } : {}),
          ...(expired
            ? {}
            : { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: environmentId }),
        };
        if (existingFileIds.has(file.id)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          continue;
        }
        const reattachMarker = reattachMarkers.find(
          (marker) =>
            !restoredMarkerIds.has(marker.id) && composerFileMatchesReattachMarker(marker, file),
        );
        if (reattachMarker) {
          restoredMarkerIds.add(reattachMarker.id);
          existingFileIds.add(file.id);
          existingFileKeys.add(key);
          if (expired) {
            expiredFileNames.push(file.name);
          } else {
            retainedUploadIds.add(file.attachmentId);
            markerReplacements.push(restored);
          }
          continue;
        }
        if (existingFileKeys.has(key)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          continue;
        }
        existingFileIds.add(file.id);
        existingFileKeys.add(key);
        if (expired) {
          expiredFileNames.push(file.name);
        } else {
          retainedUploadIds.add(file.attachmentId);
        }
        appendedFiles.push(restored);
      }
      const capacity = remainingComposerAttachmentSlots(countReservedAttachments());
      const filesToAppend = appendedFiles.slice(0, capacity);
      const skippedFiles = appendedFiles.slice(capacity);
      unrestoredFileNames = skippedFiles.map((file) => file.name);
      // A non-durable take can resurrect the stash entry after a reload;
      // deleting these uploads would leave it pointing at nothing.
      if (durable) {
        for (const file of duplicateFiles) {
          releasePersistedAttachmentUpload({
            id: file.id,
            environmentId,
            attachmentId: file.attachmentId,
          });
        }
        for (const file of skippedFiles) {
          if (file.uploadedAttachmentId) {
            releasePersistedAttachmentUpload({
              id: file.id,
              environmentId,
              attachmentId: file.uploadedAttachmentId,
            });
          }
        }
      }
      const restoredFiles = [...markerReplacements, ...filesToAppend];
      if (restoredFiles.length > 0) {
        addComposerFilesToDraft(restoredFiles);
        const restoredFilePrompt =
          openAnswer === null ? getComposerDraft(composerDraftTarget)?.prompt : undefined;
        if (restoredFilePrompt !== undefined && restoredFilePrompt !== promptRef.current) {
          promptRef.current = restoredFilePrompt;
          setComposerCursor(
            collapseExpandedComposerCursor(restoredFilePrompt, restoredFilePrompt.length),
          );
          setComposerTrigger(null);
          promptChanged = true;
        }
      }
    }

    let unrestoredImageNames: string[] = [];
    if (entry.attachments.length > 0) {
      const attachmentDraft = readAttachmentDraft();
      const existingIds = new Set(attachmentDraft.images.map((image) => image.id));
      // Filter on the draft store's dedupe key here. Counting a duplicate
      // against capacity would burn a slot the store then refuses to fill,
      // pushing a genuinely unique image into the overflow list for nothing.
      const existingDedupKeys = new Set(attachmentDraft.images.map(composerImageDedupKey));
      const capacity = remainingComposerAttachmentSlots(countReservedAttachments());
      const pending = hydrateImagesFromPersisted(entry.attachments).filter(
        (image) =>
          !existingIds.has(image.id) && !existingDedupKeys.has(composerImageDedupKey(image)),
      );
      unrestoredImageNames = pending.slice(capacity).map((image) => image.name);
      const restoredImages = pending.slice(0, capacity);
      if (restoredImages.length > 0) {
        addComposerImagesToDraft(restoredImages);
      }
    }

    const missingImageReasons: string[] = [];
    if (entry.droppedImageNames.length > 0) {
      missingImageReasons.push(
        t("{names} exceeded the stash size limit when this prompt was saved.", {
          names: entry.droppedImageNames.join(", "),
        }),
      );
    }
    if (entry.unreadableImageNames && entry.unreadableImageNames.length > 0) {
      missingImageReasons.push(
        t("{names} could not be read when this prompt was saved.", {
          names: entry.unreadableImageNames.join(", "),
        }),
      );
    }
    if (unrestoredImageNames.length > 0) {
      missingImageReasons.push(
        t("{names} could not be restored: the composer is at its {max}-attachment limit.", {
          names: unrestoredImageNames.join(", "),
          max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        }),
      );
    }
    if (unrestoredFileNames.length > 0) {
      missingImageReasons.push(
        t("{names} could not be restored: the composer is at its {max}-attachment limit.", {
          names: unrestoredFileNames.join(", "),
          max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        }),
      );
    }
    if (expiredFileNames.length > 0) {
      missingImageReasons.push(
        t(
          "{names}: stashed files are kept for 24 hours and this upload expired. Attach the file again.",
          { names: expiredFileNames.join(", ") },
        ),
      );
    }
    if (missingImageReasons.length > 0) {
      toastManager.add({
        type: "warning",
        title: t("Some attachments were not restored"),
        description: missingImageReasons.join(" "),
      });
    }

    if (promptChanged) {
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  };
  // Stable, so the call after the verify await sees a question that opened or closed during it.
  const restoreVerifiedEntryStable = useStableCallback(restoreVerifiedEntry);

  const restoreStashEntry = async (menuEntry: PromptStashEntry) => {
    const filesToVerify = menuEntry.files ?? [];
    if (filesToVerify.some((file) => file.environmentId !== environmentId)) {
      toastManager.add({
        type: "error",
        title: t("Stashed files belong to another environment"),
        description: t("Restore this prompt in the environment that received its files."),
      });
      return;
    }
    if (refuseInAnswer(menuEntry)) return;
    setIsStashMenuOpen(false);

    // An expired upload restores as a needs-reattach row instead of a reference
    // the next send would fail to verify. Verify BEFORE taking: the take
    // removes the entry from durable storage, and a tab closed during this
    // await must still find it there after reload.
    const verifications = await Promise.all(
      filesToVerify.map((file) =>
        verifyStashedAttachmentUpload({ environmentId, attachmentId: file.attachmentId }),
      ),
    );
    const expiredAttachmentIds = new Set(
      filesToVerify
        .filter((_, index) => verifications[index]?.status === "missing")
        .map((file) => file.attachmentId),
    );
    restoreVerifiedEntryStable(
      menuEntry,
      composerTargetKey(composerDraftTarget),
      expiredAttachmentIds,
    );
  };
  const restoreStashEntryStable = useStableCallback(restoreStashEntry);

  const deleteStashEntry = (entry: PromptStashEntry) => {
    const { entry: removed, durable } = takeStashEntry(entry.id);
    if (!stashQueue.some((candidate) => candidate.id !== entry.id)) {
      setIsStashMenuOpen(false);
    }
    if (durable && removed) {
      for (const file of removed.files ?? []) {
        releasePersistedAttachmentUpload({
          id: file.id,
          environmentId: file.environmentId,
          attachmentId: file.attachmentId,
        });
      }
    }
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: t("Stash entry may come back"),
        description: t(
          "Browser storage rejected the delete, so this prompt could reappear after a reload.",
        ),
        data: { hideCopyButton: true },
      });
    }
  };
  const deleteStashEntryStable = useStableCallback(deleteStashEntry);

  const stashCurrentPrompt = async () => {
    if (openAnswer !== null) {
      toastManager.add({
        type: "info",
        title: t("Answer the question before you stash"),
        description: t("Nothing was stashed. Your answer and your unsent message are unchanged."),
        data: { source: "user-action" },
      });
      return;
    }
    // Stashing clears the draft. A pasted attachment still downloading would then land in the
    // emptied composer instead of travelling with the entry it belongs to.
    if (pendingDraftWork.has(attachmentTargetKey)) {
      toastManager.add({
        type: "info",
        title: t("Still bringing attached context into this message."),
        description: t("Stash again once its chip resolves."),
      });
      return;
    }
    const replyTo = getComposerDraft(composerDraftTarget)?.replyTo;
    const trimmedPrompt = promptRef.current.trim();
    // A trailing chip only parses with whitespace after it, so keep one space to restore it.
    const endsWithChip =
      collectComposerPromptInlineTokens(promptRef.current).at(-1)?.end ===
      promptRef.current.trimEnd().length;
    const prompt = endsWithChip ? `${trimmedPrompt} ` : trimmedPrompt;
    const attachmentDraft = readAttachmentDraft();
    const images = [...attachmentDraft.images];
    const files = [...attachmentDraft.files];
    const stashedRecords: ComposerContextRecord[] = [
      ...(replyTo ? [replyTo] : []),
      ...composerThreadContexts,
      ...(getComposerDraft(composerDraftTarget)?.environmentContexts ?? []),
      ...readTerminalContexts().map(terminalContextRecord),
      ...composerReviewComments.map(reviewCommentContextRecord),
      ...composerPreviewAnnotations.map((annotation) =>
        previewAnnotationContextRecord(annotation, {
          screenshotContextId: images.some((image) => image.id === annotation.id)
            ? annotation.id
            : undefined,
        }),
      ),
    ];
    if (prompt.length === 0 && images.length === 0 && files.length === 0) {
      const entries = usePromptStashStore.getState().entries;
      const entry = entries.length === 1 ? entries[0] : undefined;
      if (entry && !entry.pendingImageCount) {
        await restoreStashEntry(entry);
      } else {
        setIsStashMenuOpen((open) => !open);
      }
      return;
    }
    // The snapshot only holds compressed images; a still-compressing one would land in the
    // emptied composer instead of travelling with this entry.
    if (countPreparingComposerImages(attachmentTargetKey) > 0) {
      toastManager.add({
        type: "info",
        title: t("Still compressing a pasted image."),
        description: t("Stash again once it finishes compressing."),
      });
      return;
    }
    const stashedFiles: PersistedComposerFileAttachment[] = [];
    for (const file of files) {
      if (composerFileNeedsReattach(file)) {
        toastManager.add({
          type: "error",
          title: t("Attach dropped files again or remove them before stashing"),
        });
        return;
      }
      const upload = readAttachmentUpload(file.id);
      if (upload?.status !== "ready" || upload.environmentId !== environmentId) {
        toastManager.add({
          type: "error",
          title: t("Wait for file uploads before stashing this prompt"),
        });
        return;
      }
      stashedFiles.push({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        attachmentId: upload.attachmentId,
        environmentId,
        ...(file.source ? { source: file.source } : {}),
      });
    }
    // Deduplicate the snapshot while encoding, not all stashes: new drafts or
    // thread switches must still be able to create their own entries.
    const attachmentKey = images
      .map((image) => `image:${image.id}`)
      .concat(files.map((file) => `file:${file.id}`))
      .join(",");
    const snapshotKey = [String(composerDraftTarget), prompt, attachmentKey].join("\n");
    if (stashInFlightRef.current.has(snapshotKey)) return;
    stashInFlightRef.current.add(snapshotKey);

    const stashTarget = composerDraftTarget;
    const entryId = randomUUID();
    const stashAndEncode = async () => {
      // Ordering matters in both directions: writing before clearing means a
      // crash or closed tab mid-encode still leaves the prompt recoverable,
      // while clearing before the async image work means edits typed during
      // encoding are not wiped.
      const { full, written, durable } = stashEntryToQueue({
        id: entryId,
        createdAt: new Date().toISOString(),
        prompt,
        attachments: [],
        ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
        droppedImageNames: [],
        unreadableImageNames: [],
        pendingImageCount: images.length,
        ...(stashedRecords.length > 0 ? { records: stashedRecords } : {}),
      });

      // A full or rejected write kept nothing, so leave the composer untouched.
      if (full) {
        toastManager.add({
          type: "warning",
          title: t(msg("Stash is full")),
          description: t(
            msg(
              "The stash holds {max} prompts. Restore or delete one to make room; the composer was left as-is.",
            ),
            { max: MAX_STASH_ENTRIES },
          ),
          data: { hideCopyButton: true },
        });
        return;
      }
      if (!written) {
        toastManager.add({
          type: "error",
          title: t("Could not stash this prompt"),
          description: t(
            "Browser storage rejected the write, so the composer was left as-is. Free up site data and try again.",
          ),
          data: { hideCopyButton: true },
        });
        return;
      }
      if (!durable) {
        toastManager.add({
          type: "warning",
          title: t("Stashed prompt will not survive a reload"),
          description: t(
            "Browser storage is unavailable, so this stash is kept in memory only for this session.",
          ),
          data: { hideCopyButton: true },
        });
      }

      promptRef.current = "";
      clearComposerDraftPromptAndImages(stashTarget);
      clearComposerDraftTerminalContexts(stashTarget);
      setComposerDraftThreadContexts(stashTarget, []);
      setComposerDraftEnvironmentContexts(stashTarget, []);
      setComposerDraftReplyTo(stashTarget, null);
      for (const comment of composerReviewComments) {
        removeComposerDraftReviewComment(stashTarget, comment.id);
      }
      for (const annotation of composerPreviewAnnotations) {
        releaseAttachmentUpload(annotation.id);
        removeComposerDraftPreviewAnnotation(stashTarget, annotation.id);
      }
      setComposerDraftPrompt(stashTarget, "");
      for (const image of images) {
        releaseAttachmentUpload(image.id);
      }
      setComposerCursor(0);
      setComposerTrigger(null);
      pulseStashBadge();

      // Images are re-encoded for the stash rather than stored verbatim: the
      // composer allows up to 10MB per image, but localStorage gives the whole
      // origin ~5MB.
      const candidateAttachments: PersistedComposerImageAttachment[] = [];
      const oversizedImageNames: string[] = [];
      const unreadableImageNames: string[] = [];
      for (const image of images) {
        const result = await compressImageForStash(image.file);
        if (!result.ok) {
          (result.reason === "too-large" ? oversizedImageNames : unreadableImageNames).push(
            image.name,
          );
          continue;
        }
        candidateAttachments.push({
          id: image.id,
          name: image.name,
          mimeType: result.image.mimeType,
          sizeBytes: result.image.sizeBytes,
          dataUrl: result.image.dataUrl,
          ...(image.source
            ? { source: resizeSnapShotSource(image.source, result.image.imageSize) }
            : {}),
        });
      }
      const { kept, droppedNames } = partitionStashAttachments(candidateAttachments);

      const { attached, durable: imagesDurable } = finalizeStashEntryImages(entryId, {
        attachments: kept,
        droppedImageNames: [...oversizedImageNames, ...droppedNames],
        unreadableImageNames,
      });
      if (attached) {
        if (!imagesDurable && durable && images.length > 0) {
          toastManager.add({
            type: "warning",
            title: t("Stashed images were not saved"),
            description: t(
              "The prompt was stashed, but browser storage rejected its images. They will be missing if you reload.",
            ),
            data: { hideCopyButton: true },
          });
        }
      } else if (kept.length > 0) {
        toastManager.add({
          type: "warning",
          title: t("Stashed images did not attach"),
          description: tn(
            kept.length,
            "That prompt was restored or deleted before {count} image finished saving. Re-attach it if you still need it.",
            "That prompt was restored or deleted before {count} images finished saving. Re-attach them if you still need them.",
          ),
          data: { hideCopyButton: true },
        });
      }
    };
    await stashAndEncode().finally(() => stashInFlightRef.current.delete(snapshotKey));
  };
  const stashCurrentPromptStable = useStableCallback(stashCurrentPrompt);

  const toggleStashMenu = () => {
    if (isComposerCollapsedMobile) {
      expandMobileComposer();
      setIsStashMenuOpen(true);
      return;
    }
    setIsStashMenuOpen((open) => !open);
  };
  const toggleStashMenuStable = useStableCallback(toggleStashMenu);

  const [stashMenuClosesOn, setStashMenuClosesOn] = useState({ prompt, composerMenuOpen });
  if (
    stashMenuClosesOn.prompt !== prompt ||
    stashMenuClosesOn.composerMenuOpen !== composerMenuOpen
  ) {
    setStashMenuClosesOn({ prompt, composerMenuOpen });
    if (stashMenuClosesOn.prompt !== prompt || composerMenuOpen) setIsStashMenuOpen(false);
  }

  // Read at event time, so the scope registers once per mounted composer instead of
  // re-registering (and reshuffling capture-scope priority) whenever a guard flips.
  const handleStashShortcut = useStableCallback((event: KeyboardEvent) => {
    // Always claim the shortcut so the browser save dialog never opens,
    // even when the composer is in a state that can't stash.
    event.preventDefault();
    event.stopPropagation();
    if (isCommandPaletteOpen() || isRevertingCheckpoint()) return;
    if (openAnswer !== null) {
      setIsStashMenuOpen((open) => !open);
      return;
    }
    if (projectSelectionRequired) return;
    void stashCurrentPromptStable();
  });
  // Capture phase while the composer is mounted, so Mod+S never reaches the browser's save
  // dialog even when a focused widget (the model picker search) stops the key.
  const embedded = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const readShortcutContext = useStableCallback(() => ({
    terminalOpen: Boolean(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        routeThreadRef,
      ).terminalOpen,
    ),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the capture-phase stash shortcut with the command registry while the composer is mounted
  useEffect(() => {
    if (hiddenThread) return;
    return registerCommands(
      { "composer.stash": handleStashShortcut },
      {
        capture: true,
        context: readShortcutContext,
        // A side chat's composer takes the keys pressed in its pane; the main one takes the rest.
        when: (event) => isInSideChatPane(event.target) === embedded,
      },
    );
  }, [embedded, hiddenThread, handleStashShortcut, readShortcutContext]);

  return {
    stashQueue,
    isStashMenuOpen,
    setIsStashMenuOpen,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
    stashCurrentPromptStable,
  };
}
