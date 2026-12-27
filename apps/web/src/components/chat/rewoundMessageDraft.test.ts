import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  COMPOSER_CONTEXT_KINDS,
  ComposerContextId,
  EnvironmentId,
  ThreadId,
  type ChatFileAttachment,
  type ChatImageAttachment,
  type KnownComposerContextKind,
  type KnownComposerContextRecord,
} from "@t3tools/contracts";
import { composerContextRecordFixtures as fixtures } from "@t3tools/contracts/testing/composerContextRecords";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import {
  buildMessageContext,
  reviewCommentContextId,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import { rewoundMessageDraft } from "./rewoundMessageDraft";

const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread-1"));

/** Rewinds a message that sent `record` as "Look at <chip> please" into the thread's draft. */
function rewind(record: KnownComposerContextRecord) {
  const attachments: Array<ChatImageAttachment | ChatFileAttachment> =
    record.kind === "image" || record.kind === "file"
      ? [
          {
            type: record.kind,
            id: record.attachmentId,
            name: record.name,
            mimeType: record.mimeType,
            sizeBytes: record.sizeBytes,
          },
        ]
      : [];
  const restored = rewoundMessageDraft({
    message: {
      text: `Look at ${formatInlineContextReference(record)} please`,
      context: { version: 1, records: [record] },
      attachments,
    },
    draft: useComposerDraftStore.getState().getComposerDraft(threadRef),
    threadId: threadRef.threadId,
  });
  const sentAgain = buildMessageContext({
    ...restored,
    attachments: attachments.map((attachment, index) => ({
      attachment: { ...attachment, id: restored.attachmentIds[index]! },
      attachmentId: attachment.id,
    })),
  });
  return { prompt: restored.prompt, records: sentAgain?.records ?? [] };
}

/**
 * What a rewound message sends again for each kind: a record of that kind, or the text the composer
 * writes for it. A kind added to the contracts does not compile until it is stated here.
 */
const sentAgainAs: Record<KnownComposerContextKind, KnownComposerContextKind | { text: string }> = {
  image: "image",
  file: "file",
  terminal: "terminal",
  element: "preview-annotation",
  "preview-annotation": "preview-annotation",
  "review-comment": "review-comment",
  mention: { text: "[index.ts](src/index.ts)" },
  skill: { text: "$pinchtab" },
  thread: "thread",
  environment: "environment",
  response: "response",
};

describe("rewoundMessageDraft", () => {
  it.each(COMPOSER_CONTEXT_KINDS)("puts what a sent %s chip stands for back", (kind) => {
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    const again = sentAgainAs[kind];

    const { prompt, records } = rewind(fixtures[kind]);

    if (typeof again !== "string") {
      expect({ prompt, records }).toEqual({ prompt: `Look at ${again.text} please`, records: [] });
      return;
    }
    expect(records.map((record) => record.kind)).toEqual([again]);
    // The composer shows a reply above the text; every other record needs its chip in it.
    expect(collectInlineContextIds(prompt)).toEqual(
      again === "response" ? [] : [records[0]!.contextId],
    );
  });

  it("brings back a message that held only review comments", () => {
    const first = fixtures["review-comment"];
    const second = { ...first, contextId: ComposerContextId.make("ctx_2"), text: "And this?" };
    const text = [first, second].map(formatInlineContextReference).join(" ");

    const restored = rewoundMessageDraft({
      message: { text, context: { version: 1, records: [first, second] } },
      draft: null,
      threadId: threadRef.threadId,
    });

    expect(restored.reviewComments).toMatchObject([{ text: first.text }, { text: second.text }]);
    expect(collectInlineContextIds(restored.prompt)).toEqual(
      restored.reviewComments.map((comment) => reviewCommentContextId(comment.id)),
    );
  });

  it("keeps a drafted comment and terminal selection that use the ids of the sent ones", () => {
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    const store = useComposerDraftStore.getState();
    const comment = fixtures["review-comment"];
    const { terminal } = fixtures;
    store.addReviewComment(threadRef, { ...reviewCommentFromRecord(comment), text: "Typed now" });
    store.addTerminalContexts(threadRef, [
      { ...terminalContextDraftFromRecord(terminal, threadRef.threadId), text: "Newer output" },
    ]);
    const drafted = collectInlineContextIds(store.getComposerDraft(threadRef)!.prompt);

    const restored = [rewind(comment), rewind(terminal)];

    expect(restored.flatMap(({ records }) => records)).toMatchObject([
      { text: comment.text },
      { text: terminal.text },
    ]);
    for (const { prompt, records } of restored) {
      expect(collectInlineContextIds(prompt)).toEqual([records[0]!.contextId]);
      expect(drafted).not.toContain(records[0]!.contextId);
    }
  });
});
