import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { environmentContextRecord } from "../../lib/composerContextRecords";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { BackgroundThreadContext } from "./backgroundThread";
import { useComposerStash } from "./useComposerStash";

type StashInput = Parameters<typeof useComposerStash>[0];

const environmentId = EnvironmentId.make("stash-env");
const PRESS_STASH = {
  key: "s",
  ...(isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true }),
};

function Harness({ input }: { input: StashInput }) {
  const stash = useComposerStash(input);
  return (
    <>
      <button onClick={() => void stash.stashCurrentPromptStable()}>{"Stash prompt"}</button>
      {stash.stashQueue.map((entry) => (
        <button key={entry.id} onClick={() => void stash.restoreStashEntryStable(entry)}>
          {`Restore ${entry.id}`}
        </button>
      ))}
    </>
  );
}

function stashInput(
  target: StashInput["composerDraftTarget"],
  promptRef: { current: string },
  overrides: Partial<StashInput> = {},
): StashInput {
  return {
    environmentId,
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-thread") },
    projectSelectionRequired: false,
    openAnswer: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerThreadContexts: [],
    attachmentTargetKey: composerTargetKey(target),
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    applyPromptReplacement: (start, end, text) => {
      promptRef.current = promptRef.current.slice(0, start) + text + promptRef.current.slice(end);
      return true;
    },
    addComposerImagesToDraft: vi.fn(),
    addComposerFilesToDraft: vi.fn(),
    countReservedAttachments: () => 0,
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
    ...overrides,
  };
}

/** Empties the stash and the draft a test wrote. */
function clearedAfterwards(target: StashInput["composerDraftTarget"]): Disposable {
  return {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(target);
      usePromptStashStore.setState({ entries: [] });
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
}

it("keeps the draft when stashing while a pasted image is still compressing", async () => {
  const target = DraftId.make("stash-preparing-image");
  using _cleared = clearedAfterwards(target);
  addPreparingComposerImages(target, [
    {
      id: "pasted",
      name: "shot.png",
      file: new File(["png"], "shot.png", { type: "image/png" }),
      hidden: false,
    },
  ]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["pasted"])),
  };
  const promptRef = { current: "Describe this screenshot" };
  const input = stashInput(target, promptRef);
  await using _screen = await render(<Harness input={input} />);

  await act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { ...PRESS_STASH, bubbles: true, cancelable: true }),
    );
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Describe this screenshot");
  expect(countPreparingComposerImages(target)).toBe(1);
});

it("stashes a side chat's prompt when Mod+S is pressed inside its pane", async () => {
  const target = DraftId.make("stash-side-chat");
  using _cleared = clearedAfterwards(target);
  const promptRef = { current: "Side chat question" };
  const input = stashInput(target, promptRef);
  // SideThreadPane renders an on-screen side chat this way.
  await using screen = await render(
    <BackgroundThreadContext value>
      <div data-side-chat-pane="stash-side-thread">
        <textarea aria-label="Side chat composer" />
        <Harness input={input} />
      </div>
    </BackgroundThreadContext>,
  );

  const composer = screen.container.querySelector("textarea")!;
  composer.focus();
  const event = new KeyboardEvent("keydown", { ...PRESS_STASH, bubbles: true, cancelable: true });
  await act(() => {
    composer.dispatchEvent(event);
  });

  expect(event.defaultPrevented).toBe(true);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Side chat question",
    ]);
  });
});

const STASHED_IMAGE = {
  id: "stashed-image",
  name: "plan.png",
  mimeType: "image/png",
  sizeBytes: 3,
  dataUrl: "data:image/png;base64,cG5n",
};
const IMAGE_CHIP = formatInlineContextReference({
  kind: "image",
  contextId: STASHED_IMAGE.id,
  label: STASHED_IMAGE.name,
});

/** A thread with an unsent message and image, whose message box shows the answer to a question. */
function answeringWithUnsentMessage(name: string) {
  const target: ScopedThreadRef = { environmentId, threadId: ThreadId.make(name) };
  const store = useComposerDraftStore.getState();
  const file = new File(["png"], "shot.png", { type: "image/png" });
  store.setPrompt(target, "Unsent message");
  store.addImages(target, [
    {
      type: "image",
      id: `${name}-image`,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: "data:image/png;base64,cG5n",
      file,
    },
  ]);
  const promptRef = { current: "My answer" };
  const input = stashInput(target, promptRef, {
    openAnswer: { takesText: true, takesThreads: true, takesAttachments: true },
  });
  return { input, promptRef, readDraft: () => store.getComposerDraft(target) };
}

it("restoring a stash while a question is open keeps the unsent thread draft", async () => {
  const { input, promptRef, readDraft } = answeringWithUnsentMessage("stash-restore-question");
  using _cleared = clearedAfterwards(input.composerDraftTarget);
  usePromptStashStore.getState().stashEntry({
    id: "stashed",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: `Stashed ${IMAGE_CHIP} text`,
    attachments: [STASHED_IMAGE],
    droppedImageNames: [],
  });
  const before = readDraft();
  await using screen = await render(<Harness input={input} />);

  await userEvent.click(screen.getByRole("button", { name: "Restore stashed" }));
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));

  expect(readDraft()).toEqual(before);
  // The answer sends its images beside the text, so the chip goes and the image stays.
  expect(promptRef.current).toBe("My answer\n\nStashed text");
  expect(input.addComposerImagesToDraft).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ id: STASHED_IMAGE.id }),
  ]);
});

it.each([
  { name: "text for a choice-only question", answer: { takesText: false }, entry: {} },
  {
    name: "an image the server can't take",
    answer: { takesAttachments: false },
    entry: { attachments: [STASHED_IMAGE] },
  },
  {
    name: "a machine",
    answer: {},
    entry: {
      records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
    },
  },
])("a stash entry the answer can't carry stays in the stash: $name", async ({ answer, entry }) => {
  const { input, promptRef, readDraft } = answeringWithUnsentMessage("stash-refused");
  using _cleared = clearedAfterwards(input.composerDraftTarget);
  usePromptStashStore.getState().stashEntry({
    id: "refused",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Stashed text",
    attachments: [],
    droppedImageNames: [],
    ...entry,
  });
  const before = readDraft();
  const openAnswer = { ...input.openAnswer!, ...answer };
  await using screen = await render(<Harness input={{ ...input, openAnswer }} />);

  await userEvent.click(screen.getByRole("button", { name: "Restore refused" }));

  expect(usePromptStashStore.getState().entries.map(({ id }) => id)).toEqual(["refused"]);
  expect(promptRef.current).toBe("My answer");
  expect(readDraft()).toEqual(before);
});

// The command palette and a retry's rewind both stash through the same call as the button here.
it.each(["the shortcut", "the palette or a retry"])(
  "stashing with %s while a question is open keeps the unsent thread draft",
  async (entryPoint) => {
    const { input, promptRef, readDraft } = answeringWithUnsentMessage("stash-question");
    using _cleared = clearedAfterwards(input.composerDraftTarget);
    const before = readDraft();
    await using screen = await render(<Harness input={input} />);

    if (entryPoint === "the shortcut") {
      await act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { ...PRESS_STASH, bubbles: true, cancelable: true }),
        );
      });
    } else {
      await userEvent.click(screen.getByRole("button", { name: "Stash prompt" }));
    }

    expect(readDraft()).toEqual(before);
    expect(promptRef.current).toBe("My answer");
    expect(usePromptStashStore.getState().entries).toEqual([]);
  },
);
