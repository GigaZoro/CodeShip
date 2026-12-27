import type {
  ComposerContextId,
  EnvironmentContextRecord,
  KnownComposerContextKind,
  KnownComposerContextRecord,
  PreviewAnnotationPayload,
  ResponseContextRecord,
  ThreadContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";

import { type ComposerThreadDraftState, terminalContextDedupKey } from "../../composerDraftStore";
import {
  asKnownContextRecord,
  previewAnnotationContextId,
  previewAnnotationFromRecord,
  resolveUserMessageContext,
  reviewCommentContextId,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  producerIdFromComposerContextId,
  removeInlineContextReference,
} from "../../lib/composerContextReferences";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import { randomUUID } from "../../lib/utils";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import type { ChatMessage } from "../../types";
import { CLAUDE_ULTRATHINK_PREFIX } from "./composerPromptHistory";

interface ChipTarget {
  readonly kind: KnownComposerContextKind;
  readonly contextId: ComposerContextId;
}

/**
 * What a rewound message adds to `draft`: its text and an entry for every record a chip in it
 * points at. An id the draft already uses is replaced, so neither side overwrites the other.
 */
export function rewoundMessageDraft(input: {
  readonly message: Pick<ChatMessage, "text" | "context" | "attachments">;
  readonly draft: ComposerThreadDraftState | null;
  readonly threadId: ThreadId;
}) {
  const { draft, threadId } = input;
  const resolved = resolveUserMessageContext(input.message);
  const records = resolved.records.flatMap((record) => asKnownContextRecord(record) ?? []);
  const sent = resolved.text.trim();
  const text = stripAttachmentOnlyBootstrapPrompt(
    sent.startsWith(CLAUDE_ULTRATHINK_PREFIX) ? sent.slice(CLAUDE_ULTRATHINK_PREFIX.length) : sent,
  );

  const usedIds = new Set(
    draft === null
      ? []
      : [
          ...draft.images,
          ...draft.files,
          ...draft.terminalContexts,
          ...draft.reviewComments,
          ...draft.previewAnnotations,
        ].map((entry) => entry.id),
  );
  const freeId = (id: string) => {
    const free = usedIds.has(id) ? randomUUID() : id;
    usedIds.add(free);
    return free;
  };

  // The composer finds an annotation's screenshot by the annotation's own id.
  const annotationIdByScreenshot = new Map(
    records.flatMap((record) =>
      record.kind === "preview-annotation" && record.screenshotContextId !== undefined
        ? [[record.screenshotContextId, previewAnnotationFromRecord(record).id] as const]
        : [],
    ),
  );
  const attachments = (input.message.attachments ?? []).map((attachment) => {
    const contextId = records.find(
      (record) => "attachmentId" in record && record.attachmentId === attachment.id,
    )?.contextId;
    const kind = attachment.type === "image" ? ("image" as const) : ("file" as const);
    return {
      kind,
      contextId,
      id:
        contextId === undefined
          ? randomUUID()
          : freeId(
              annotationIdByScreenshot.get(contextId) ??
                producerIdFromComposerContextId(kind, contextId),
            ),
    };
  });
  const attachmentFor = (contextId: ComposerContextId | undefined) =>
    contextId === undefined
      ? undefined
      : attachments.find((attachment) => attachment.contextId === contextId);

  const terminalContexts: TerminalContextDraft[] = [];
  const reviewComments: ReviewCommentContext[] = [];
  const previewAnnotations: PreviewAnnotationPayload[] = [];
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  const replies: ResponseContextRecord[] = [];

  /** Adds the record's entry. Returns its chip, or the text the chip becomes. */
  const restore = (record: KnownComposerContextRecord): ChipTarget | string | null => {
    switch (record.kind) {
      case "image":
      case "file": {
        const attachment = attachmentFor(record.contextId);
        if (!attachment) return null;
        const { kind, id } = attachment;
        return { kind, contextId: toKindScopedComposerContextId(kind, id) };
      }
      case "terminal": {
        const sentContext = terminalContextDraftFromRecord(record, threadId);
        const drafted = draft?.terminalContexts.find(
          (entry) => terminalContextDedupKey(entry) === terminalContextDedupKey(sentContext),
        );
        const context = drafted ?? { ...sentContext, id: freeId(sentContext.id) };
        if (!drafted) terminalContexts.push(context);
        return {
          kind: "terminal",
          contextId: toKindScopedComposerContextId("terminal", context.id),
        };
      }
      case "review-comment": {
        const comment = reviewCommentFromRecord(record);
        const id = freeId(comment.id);
        reviewComments.push({ ...comment, id });
        return { kind: "review-comment", contextId: reviewCommentContextId(id) };
      }
      case "element":
      case "preview-annotation": {
        const annotation =
          record.kind === "element"
            ? elementContextToPreviewAnnotation(
                record,
                producerIdFromComposerContextId("element", record.contextId),
                new Date().toISOString(),
              )
            : previewAnnotationFromRecord(record);
        const screenshot =
          record.kind === "element" ? undefined : attachmentFor(record.screenshotContextId);
        const id = screenshot?.id ?? freeId(annotation.id);
        previewAnnotations.push({ ...annotation, id });
        return { kind: "preview-annotation", contextId: previewAnnotationContextId(id) };
      }
      case "thread":
        threadContexts.push(record);
        return record;
      case "environment":
        environmentContexts.push(record);
        return record;
      case "response":
        // The composer shows a reply above the text, not as a chip in it.
        replies.push(record);
        return null;
      // The draft holds no records of these two; the composer writes them as text.
      case "mention":
        return serializeComposerFileLink(record.path);
      case "skill":
        return `$${record.name}`;
    }
  };

  const referenced = new Set(collectInlineContextIds(text));
  const chips = new Map<string, ChipTarget | string>();
  for (const record of records) {
    if (!referenced.has(record.contextId)) continue;
    const chip = restore(record);
    if (chip !== null) chips.set(record.contextId, chip);
  }
  const prompt = replaceComposerContextReferences(
    // A chip without an entry in the draft would show as unavailable.
    [...referenced].reduce(
      (current, contextId) =>
        chips.has(contextId) ? current : removeInlineContextReference(current, contextId).prompt,
      text,
    ),
    (reference) => {
      const chip = chips.get(reference.contextId)!;
      return typeof chip === "string"
        ? chip
        : formatInlineContextReference({
            kind: chip.kind,
            contextId: chip.contextId,
            label: reference.label,
          });
    },
  ).trim();

  return {
    prompt,
    /** The draft id of each attachment of the message, in the message's order. */
    attachmentIds: attachments.map((attachment) => attachment.id),
    terminalContexts,
    reviewComments,
    previewAnnotations,
    threadContexts,
    environmentContexts,
    replyTo: replies[0] ?? null,
  };
}
