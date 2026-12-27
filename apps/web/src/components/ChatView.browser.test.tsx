import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  IssueTrackerKind,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
  WS_METHODS,
  type IssueDetail,
  type IssueSummary,
  type IssueRef,
  type ProjectReadFileInput,
  type ProjectWriteFileInput,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent, type Locator } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { draftSendState } from "~/components/chat/chatViewSend";
import { getUnsavedProjectFileQueryData } from "~/components/files/projectFilesQueryState";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { usePromptStashStore } from "~/promptStashStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { environmentThreadDetails } from "~/state/threads";
import { startThreadOutboxDelivery } from "~/threadOutboxDelivery";
import { THREAD_OUTBOX_STORAGE_KEY, useThreadOutboxStore } from "~/threadOutboxStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerAssetUrls,
  answerRpc,
  assistantItem,
  dispatchedCommands,
  emitThreadEvent,
  emitThreadSynchronized,
  hasPendingAssetUrl,
  installFakeEnvironment,
  loseConnection,
  pendingRequest,
  rejectPendingCommand,
  runningRun,
  threadWithHistory,
  threadWithQuestion,
  threadWorking,
  userItem,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { inUkrainian } from "../../test/language";
import { act, fakeTimers, render } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(ready: Promise<void> = Promise.resolve()): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    void ready.then(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const received = Promise.withResolvers<void>();
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    received.resolve();
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return {
    calls,
    received: received.promise,
    release,
    [Symbol.dispose]: () => answer[Symbol.dispose](),
  };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock("~/speech/useEnvironmentSpeechInput", { spy: true });
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

/** Lays the app out as a user sees it. */
function applyStylesheet(): Disposable {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("opens a linked Linear issue from an inactive thread's sidebar badge", async () => {
  using _style = applyStylesheet();
  const first = threadWithHistory("issue-first", 1);
  const linked = threadWithHistory("issue-linked", 1);
  const issueRef = {
    projectId: PROJECT_ID,
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
  } satisfies IssueRef;
  const issue: ThreadIssueLink = {
    ...issueRef,
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: "#123",
    title: "Add keyboard support",
  };
  const completed = {
    ...issue,
    key: "WEB-124",
    displayKey: "WEB-124",
    url: "https://linear.app/example/issue/WEB-124/keep-tabs-visible",
    title: "Keep tabs visible",
  };
  const grouped = threadWithHistory("issue-grouped", 1);
  using _environment = installFakeEnvironment([
    first,
    {
      ...linked,
      issues: [issue],
      pullRequests: [
        {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 124,
          url: "https://github.com/pingdotgg/t3code/pull/124",
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    },
    { ...grouped, issues: [completed, issue] },
  ]);
  const liveTitle = "Add keyboard shortcuts to the sidebar";
  const summary = (input: IssueRef) => {
    const isCompleted = input.key === completed.key;
    expect(input).toEqual({ ...issueRef, key: isCompleted ? completed.key : issue.key });
    return {
      ...(isCompleted ? completed : issue),
      title: isCompleted ? completed.title : liveTitle,
      author: { login: "sam", name: null, avatarUrl: null },
      state: isCompleted
        ? { category: "closed", closeReason: "completed", name: "Done" }
        : { category: "open", name: "Open" },
      createdAt: issue.linkedAt,
      updatedAt: issue.linkedAt,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 3,
    } satisfies IssueSummary;
  };
  using _summary = answerRpc(WS_METHODS.issuesSummary, (input: IssueRef) =>
    Effect.succeed(summary(input)),
  );
  const readInFull: string[] = [];
  using _detail = answerRpc(WS_METHODS.issuesDetail, (input: IssueRef) => {
    readInFull.push(input.key);
    return Effect.succeed({
      ...summary(input),
      projectTitle: "render",
      writable: false,
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        labels: false,
        assignees: false,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: false,
        search: false,
      },
      viewerPermissions: {
        setState: false,
        comment: false,
        edit: false,
        labels: false,
        assignees: false,
      },
      states: [],
      viewer: null,
      body: "",
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    } satisfies IssueDetail);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByRole("button", {
    name: `Issue ${issue.displayKey}: ${issue.title}, Open`,
  });
  await expect.element(badge).toBeVisible();
  expect((await badge.findElement()).querySelector("span")).toHaveClass(/text-emerald-600/);
  await expect.element(badge).toHaveTextContent("123");
  await expect.element(badge).not.toHaveTextContent("#");
  const prBadge = page.getByRole("link", { name: "PR #124, status pending" });
  await expect.element(prBadge).toHaveTextContent("124");
  for (const control of [badge, prBadge]) {
    expect((await control.findElement()).querySelector("span")).toHaveClass(
      "contents",
      "text-xs",
      "tabular-nums",
    );
  }
  const groupedBadge = page.getByRole("button", { name: "2 linked issues" });
  await vi.waitFor(() =>
    expect(groupedBadge.element().querySelector("span")).toHaveClass(/text-emerald-600/),
  );
  await userEvent.hover(badge);
  const issueName = `Issue ${issue.displayKey}: ${liveTitle}`;
  const previewLink = page.getByRole("link", { name: issueName });
  await userEvent.hover(previewLink.getByText("sam", { exact: true }));
  await expect.element(previewLink).toBeVisible();
  const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  const previewCard = await previewLink.findElement();
  await act(() => previewCard.dispatchEvent(contextMenu));
  expect(contextMenu.defaultPrevented).toBe(false);
  await userEvent.click(badge);
  const issueRow = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: issueName });
  await expect.element(issueRow.getByRole("img", { name: "Open" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "3 comments" })).toBeVisible();
  await expect.element(issueRow.getByRole("img", { name: "Linear" })).toBeVisible();
  await expect.element(issueRow.getByText(issue.scope, { exact: true })).toBeVisible();
  // Badges and rows never read a whole issue: that is a tracker request for each of them.
  expect(readInFull).toEqual([]);
  await userEvent.click(issueRow);
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${linked.id}`);
  await expect.element(page.getByRole("heading", { name: liveTitle })).toBeVisible();
  expect(readInFull).toEqual([issue.key]);
  await act(() => {
    useRightPanelStore.setState({ threadPanelInlineOpen: true });
    useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, linked.id));
  });
  const threadDetails = page.getByRole("region", { name: "Thread details" });
  await threadDetails.getByRole("button", { name: /^Workspace and Git controls/ }).click();
  await expect
    .element(
      threadDetails.getByRole("link", {
        name: issueName,
        exact: true,
      }),
    )
    .toBeVisible();
});

it("a machine chip stashed in one thread restores with its machine in another", async () => {
  const other = threadWithHistory("thread-stash-restore", 1);
  const asking = threadWithQuestion("thread-stash-question", "Which file should change?");
  using _environment = installFakeEnvironment([other, asking]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-stash-machine");
  const machine = environmentContextRecord(EnvironmentId.make("environment-build"), "Build box");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-stash-machine"),
  });
  drafts.setPrompt(draftId, "Deploy on ");
  drafts.addEnvironmentContexts(draftId, [machine]);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const pressStashShortcut = async () => {
    await userEvent.click(editor);
    await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  };
  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  // A draft can't stash until the shell snapshot lists its project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await pressStashShortcut();
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toHaveLength(1));

  // An answer carries no machines, so an open question refuses the restore and keeps the entry.
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${asking.id}` });
  await expect
    .element(page.getByLabelText("Message input").getByText("Which file should change?"))
    .toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("This prompt can't go in the answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText("Answer 0 for thread-stash-restore.")).toBeVisible();
  await pressStashShortcut();

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Deploy on"));
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, other.id))
      ?.environmentContexts,
  ).toEqual([machine]);
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftId)?.environmentContexts ?? [],
  ).toEqual([]);
});

it("a question that opens while a stashed file is checked keeps a machine stash", async () => {
  const thread = threadWithHistory("thread-stash-late-question", 1);
  const asking = threadWithQuestion("thread-stash-late-question", "Which file should change?");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || !question) throw new Error("threadWithQuestion has no question");
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  usePromptStashStore.getState().stashEntry({
    id: "stash-late-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Deploy on ",
    attachments: [],
    files: [
      {
        id: "file-notes",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "attachment-notes",
        environmentId: ENVIRONMENT_ID,
      },
    ],
    droppedImageNames: [],
    records: [environmentContextRecord(EnvironmentId.make("environment-build"), "Build box")],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-stash-late-question.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));

  // The question opens while the restore still waits on the server's file check.
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: question });
  await emitThreadEvent(thread.id, { type: "runtime-request.updated", payload: request });
  await expect.element(page.getByText("Which file should change?")).toBeVisible();
  await answerAssetUrls();

  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("This prompt can't go in the answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
});

it("the stash works on the open answer and leaves the unsent message alone", async () => {
  const asking = threadWithQuestion("thread-stash-answer", "Which file should change?");
  const typed = {
    ...asking,
    items: asking.items.map((item) =>
      item.type === "user_input_request"
        ? {
            ...item,
            questions: item.questions.map((question) => ({ ...question, allowCustomAnswer: true })),
          }
        : item,
    ),
  };
  using _environment = installFakeEnvironment([typed]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const target = scopeThreadRef(ENVIRONMENT_ID, asking.id);
  const store = useComposerDraftStore.getState();
  const image = new File([PNG], "shot.png", { type: "image/png" });
  store.setPrompt(target, "Unsent message");
  store.addImages(target, [
    {
      type: "image",
      id: "unsent-image",
      name: image.name,
      mimeType: image.type,
      sizeBytes: image.size,
      previewUrl: URL.createObjectURL(image),
      file: image,
    },
  ]);
  const unsent = () => {
    const draft = store.getComposerDraft(target);
    return { prompt: draft?.prompt, images: draft?.images.map(({ id }) => id) };
  };
  const before = unsent();
  usePromptStashStore.getState().stashEntry({
    id: "stash-into-answer",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "and its test",
    attachments: [],
    droppedImageNames: [],
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${asking.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await expect
    .element(page.getByLabelText("Message input").getByText("Which file should change?"))
    .toBeVisible();
  await userEvent.click(editor);
  await insertText("src/index.ts");
  await expect.element(editor).toHaveTextContent("src/index.ts");

  await userEvent.click(page.getByRole("button", { name: /^Stashed prompts/ }));
  await userEvent.click(page.getByRole("button", { name: /^Restore stashed prompt/ }));
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  expect(unsent()).toEqual(before);
  await vi.waitFor(() =>
    expect(editor.element().textContent).toMatch(/src\/index\.ts\s*and its test/),
  );

  await act(() => openCommandPalette({ query: ">Stash prompt" }));
  await userEvent.click(page.getByRole("option", { name: /^Stash prompt/ }));
  await expect.element(page.getByText("Answer the question before you stash")).toBeVisible();
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(unsent()).toEqual(before);
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a failed image-only first send of a new thread keeps the new draft", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-image-only-interrupted");
  const threadId = ThreadId.make("thread-image-only-interrupted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId,
    });
  // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const upload = Promise.withResolvers<void>();
  using _uploads = acceptAttachmentUploads(upload.promise);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  (await editor.findElement()).dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("button", { name: "Submitting message" })).toBeDisabled();
  // A pending image must not subscribe to the reserved thread before the shell lists it.
  const detail = environmentThreadDetails.quietThreadAtom(scopeThreadRef(ENVIRONMENT_ID, threadId));
  const subscribedDuringUpload = appAtomRegistry.getNodes().has(detail);
  upload.resolve();
  await launch.received;
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  expect(launch.calls).toHaveLength(1);
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
  expect(subscribedDuringUpload).toBe(false);
  expect(
    fetchSpy.mock.calls
      .map(([input]) => String(input instanceof Request ? input.url : input))
      .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`)),
  ).toEqual([]);
});

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    (await editor.findElement()).dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once the image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once the image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once the image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once the image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once the image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    if (kind === "new") {
      await launch.received;
      expect(launch.calls).toHaveLength(1);
    } else {
      await expect.poll(dispatchedCommands).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: thread.id,
          attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
        }),
      );
    }
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (await editor.findElement()).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("opens the thread actions menu for an older settled thread the shell leaves out", async () => {
  const thread = { ...threadWithHistory("older-settled", 1), olderSettled: true as const };
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("older-settled: question 0")).toBeVisible();

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  // Without a bound the poll runs to the test deadline and reports a bare timeout.
  await expect
    .element(page.getByRole("menuitem", { name: "Rename thread" }), { timeout: 5_000 })
    .toBeVisible();
});

it("retains each thread's diff selection when returning from another thread or Settings", async () => {
  const a = threadWithHistory("diff-selection-a", 1);
  const b = threadWithHistory("diff-selection-b", 1);
  using _environment = installFakeEnvironment([a, b]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const aRef = scopeThreadRef(ENVIRONMENT_ID, a.id);
  const bRef = scopeThreadRef(ENVIRONMENT_ID, b.id);
  useRightPanelStore.getState().open(aRef, "diff");
  useRightPanelStore.getState().open(bRef, "diff");
  useDiffPanelStore.getState().selectBranchBaseRef(bRef, "origin/release");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${a.id}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  await act(() => useDiffPanelStore.getState().selectGitScope(aRef, "unstaged"));

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: b.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${b.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, bRef)).toEqual({
    kind: "branch",
    baseRef: "origin/release",
  });
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef)).toEqual({
    kind: "unstaged",
  });

  await act(() => useDiffPanelStore.getState().selectTurn(aRef, a.runs[0]!.id));
  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: a.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${a.id}.`)).toBeVisible();
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, aRef),
  ).toMatchObject({
    kind: "turn",
    turnId: a.runs[0]!.id,
  });
});

/** Serves these files by full path and holds every save until `finishSave`, until disposed. */
function holdFileSaves(files: Record<string, string>) {
  const saves = new Map(
    Object.keys(files).map((file) => [file, Promise.withResolvers<void>()] as const),
  );
  const read = answerRpc(
    WS_METHODS.projectsReadFile,
    ({ cwd, relativePath }: ProjectReadFileInput) =>
      Effect.sync(() => {
        const contents = files[`${cwd}/${relativePath}`] ?? "";
        return { relativePath, contents, byteLength: contents.length, truncated: false };
      }),
  );
  const write = answerRpc(
    WS_METHODS.projectsWriteFile,
    ({ cwd, relativePath, contents }: ProjectWriteFileInput) =>
      Effect.promise(async () => {
        await saves.get(`${cwd}/${relativePath}`)?.promise;
        files[`${cwd}/${relativePath}`] = contents;
        return { relativePath };
      }),
  );
  return {
    finishSave: async (cwd: string, relativePath: string) => {
      saves.get(`${cwd}/${relativePath}`)?.resolve();
      await vi.waitFor(() =>
        expect(getUnsavedProjectFileQueryData(ENVIRONMENT_ID, cwd, relativePath)).toBeNull(),
      );
    },
    [Symbol.dispose]: () => {
      read[Symbol.dispose]();
      write[Symbol.dispose]();
    },
  };
}

/** The dot on a file's tab in the right panel while it has unsaved text. */
async function unsavedMark(file: string) {
  const close = page.getByRole("button", { name: `Close ${file}`, exact: true });
  return (await close.findElement()).querySelector("span.rounded-full");
}

async function openChatsWithFile(
  chats: ReadonlyArray<ReturnType<typeof threadWithHistory>>,
  file: string,
) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const style = applyStylesheet();
  // A task box in the rendered view edits the file with one click.
  localStorage.setItem("t3code.renderMarkdown", "true");
  await page.viewport(1400, 900);
  for (const chat of chats) {
    useRightPanelStore.getState().openFile(scopeThreadRef(ENVIRONMENT_ID, chat.id), file);
  }
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${chats[0]!.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  return {
    goTo: (chat: ReturnType<typeof threadWithHistory>) =>
      act(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId: chat.id },
        }),
      ),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      localStorage.removeItem("t3code.renderMarkdown");
      style[Symbol.dispose]();
    },
  };
}

it("a file saved while another project's chat is open loses its unsaved mark and follows the agent", async () => {
  const other = ProjectId.make("project-save-away");
  const editing = threadWithHistory("save-away-editing", 1);
  const elsewhere = { ...threadWithHistory("save-away-elsewhere", 1), projectId: other };
  using _environment = installFakeEnvironment([editing, elsewhere], {
    extraProjects: [{ id: other, title: "save-away" }],
  });
  const files = { "/workspace/render/away.md": "- [ ] Write the plan\n" };
  using saves = holdFileSaves(files);
  await using app = await openChatsWithFile([editing], "away.md");
  await userEvent.click(page.getByRole("checkbox", { name: "Write the plan" }));
  await vi.waitFor(async () => expect(await unsavedMark("away.md")).not.toBeNull());

  await app.goTo(elsewhere);
  await expect.element(page.getByText(`Answer 0 for ${elsewhere.id}.`)).toBeVisible();
  await saves.finishSave("/workspace/render", "away.md");
  await app.goTo(editing);

  await expect.element(page.getByRole("checkbox", { name: "Write the plan" })).toBeChecked();
  await vi.waitFor(async () => expect(await unsavedMark("away.md")).toBeNull());

  files["/workspace/render/away.md"] = "The agent rewrote the plan.\n";
  await emitThreadEvent(editing.id, {
    type: "turn-item.updated",
    payload: {
      ...assistantItem(editing.id, editing.runs[0]!.id, "save-away-agent-edit", 2, ""),
      type: "command_execution",
      input: "write the plan",
    },
  });
  await expect.element(page.getByText("The agent rewrote the plan.")).toBeVisible();
});

it.each([
  { place: "project", cwd: "/workspace/same-path", projectId: ProjectId.make("same-path") },
  {
    place: "worktree",
    cwd: "/workspace/render-worktree",
    worktreePath: "/workspace/render-worktree",
  },
])(
  "a save marks only its own file when another $place has the same path open",
  async ({ place, cwd, ...where }) => {
    const file = `same-${place}.md`;
    const here = threadWithHistory(`same-path-here-${place}`, 1);
    const there = { ...threadWithHistory(`same-path-there-${place}`, 1), ...where };
    using _environment = installFakeEnvironment([here, there], {
      extraProjects: [{ id: ProjectId.make("same-path"), title: "same-path" }],
    });
    using saves = holdFileSaves({
      [`/workspace/render/${file}`]: "- [ ] Task here\n",
      [`${cwd}/${file}`]: "- [ ] Task there\n",
    });
    await using app = await openChatsWithFile([here, there], file);
    await userEvent.click(page.getByRole("checkbox", { name: "Task here" }));
    await vi.waitFor(async () => expect(await unsavedMark(file)).not.toBeNull());

    await app.goTo(there);
    await expect.element(page.getByRole("checkbox", { name: "Task there" })).toBeVisible();
    expect(await unsavedMark(file)).toBeNull();

    await userEvent.click(page.getByRole("checkbox", { name: "Task there" }));
    await vi.waitFor(async () => expect(await unsavedMark(file)).not.toBeNull());
    await saves.finishSave("/workspace/render", file);
    // The dot is drawn after the save reports; let a wrong removal reach the screen.
    await act(() => {});
    expect(await unsavedMark(file)).not.toBeNull();

    await saves.finishSave(cwd, file);
    await vi.waitFor(async () => expect(await unsavedMark(file)).toBeNull());
  },
);

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect((await editor.findElement()).textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

function holdMessageDispatch(...threads: ReturnType<typeof threadWithHistory>[]) {
  return installFakeEnvironment(threads, {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
}

async function openSendTest(threadId: ThreadId) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return { router, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
}

it("shows an unconfirmed message after returning to its thread until dispatch settles", async () => {
  const thread = threadWithHistory("pending-send", 1);
  const other = threadWithHistory("other-thread", 1);
  using _environment = holdMessageDispatch(thread, other);
  await using app = await openSendTest(thread.id);
  const { router } = app;
  const open = async (threadId: ThreadId) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${threadId}.`)).toBeVisible();
  };
  const editor = page.getByTestId("composer-editor");
  const pending = page.getByRole("region", { name: "Conversation" }).getByText("Slow prompt");
  const busy = page.getByRole("button", { name: "Submitting message" });
  const dispatches = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("Slow prompt{Enter}");
  await vi.waitFor(() => expect(dispatches()).toHaveLength(1));
  await expect.element(pending).toBeVisible();

  await open(other.id);
  await expect.element(pending).not.toBeInTheDocument();
  await expect.element(busy).not.toBeInTheDocument();
  await open(thread.id);
  await expect.element(pending, { timeout: 5_000 }).toBeVisible();
  await expect.element(busy).toBeDisabled();

  await act(() => router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await open(thread.id);
  await expect.element(pending).toBeVisible();
  await expect.element(busy).toBeDisabled();
  await userEvent.click(editor);
  await userEvent.keyboard("Next draft{Enter}");
  expect(dispatches()).toHaveLength(1);
  await rejectPendingCommand("Dispatch failed");
  await expect.element(pending).not.toBeInTheDocument();
  await expect.element(busy).not.toBeInTheDocument();
  expect((await editor.findElement()).textContent).toContain("Next draft");
});

it.each([
  { chat: "short", turns: 1 },
  { chat: "scrolling", turns: 8 },
])("keeps a $chat chat still while its sync line comes and goes", async ({ chat, turns }) => {
  using _style = applyStylesheet();
  const working = threadWorking(`sync-${chat}`, turns);
  const queued = {
    ...runningRun(working.id, "queued-run", turns + 2, "queued-message"),
    status: "queued" as const,
    startedAt: null,
  };
  using _environment = installFakeEnvironment([{ ...working, runs: [...working.runs, queued] }], {
    holdThreadSync: true,
  });
  await using _app = await openSendTest(working.id);
  const answer = page.getByText(`Working on ${working.id}…`);
  const remove = page.getByRole("button", { name: "Remove queued message" });
  const tops = async () => {
    const rows = await Promise.all([answer, remove].map((row) => row.findElement()));
    return rows.map((row) => row.getBoundingClientRect().top);
  };
  const syncing = page.getByText("Syncing messages...");

  await expect.element(remove).toBeVisible();
  const beforeLine = await tops();
  await expect.element(syncing).toBeVisible();
  const whileSyncing = await tops();
  await emitThreadSynchronized(working.id);
  await expect.element(syncing).not.toBeInTheDocument();
  expect({ whileSyncing, synced: await tops() }).toEqual({
    whileSyncing: beforeLine,
    synced: beforeLine,
  });
});

/** The messages this browser keeps for the thread until its machine is back. */
const waitingOffline = (threadId: ThreadId) =>
  useThreadOutboxStore
    .getState()
    .messages.filter((message) => message.threadId === threadId)
    .map((message) => message.text);

async function replaceDraft(editor: Locator, text: string) {
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText(text);
  await expect.element(editor).toHaveTextContent(text);
}

it("saving a queued message edit while the machine is offline does not queue a second message", async () => {
  await page.viewport(1400, 900);
  const working = threadWorking("offline-edit");
  const queued = {
    ...runningRun(working.id, "queued-run", 3, "queued-message"),
    status: "queued" as const,
    startedAt: null,
  };
  using _environment = installFakeEnvironment([{ ...working, runs: [...working.runs, queued] }]);
  await using _app = await openSendTest(working.id);
  await userEvent.click(page.getByRole("button", { name: "Edit queued message" }));
  const editor = page.getByRole("textbox", { name: `Message ${working.title}`, exact: true });

  using _outage = await loseConnection();
  await replaceDraft(editor, "Run lint and tests");
  await userEvent.keyboard("{Enter}");

  expect(waitingOffline(working.id)).toEqual([]);
  await expect.element(page.getByText("Not connected: queued message not updated")).toBeVisible();
  await expect.element(editor).toHaveTextContent("Run lint and tests");
  await expect
    .element(page.getByRole("button", { name: "Cancel editing queued message" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Update queued message" })).toBeEnabled();
});

it("Edit returns a waiting message to the composer, unless another tab already took it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("offline-take-back", 1);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const queue = page.getByRole("button", { name: "Queue until Render scenarios reconnects" });
  const editWaiting = page.getByRole("button", { name: "Edit", exact: true });

  using _outage = await loseConnection();
  await replaceDraft(editor, "Fix the build");
  await userEvent.click(queue);
  await userEvent.click(editWaiting);
  await expect.element(editor).toHaveTextContent("Fix the build");
  expect(waitingOffline(thread.id)).toEqual([]);

  await userEvent.click(queue);
  await expect.element(editor).not.toHaveTextContent("Fix the build");
  // Another tab takes it, and the browser has not told this one.
  localStorage.setItem(
    THREAD_OUTBOX_STORAGE_KEY,
    JSON.stringify({ version: 1, state: { messages: [] } }),
  );
  await userEvent.click(editWaiting);
  await expect.element(editWaiting).not.toBeInTheDocument();
  await expect.element(editor).not.toHaveTextContent("Fix the build");
});

it("only a plain message waits for an offline machine; commands stay in the composer", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("offline-commands", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openSendTest(thread.id);
  using _delivery = { [Symbol.dispose]: startThreadOutboxDelivery(appAtomRegistry) };
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const submit = page.getByRole("button", { name: "Submit message" });

  {
    using _outage = await loseConnection();
    await replaceDraft(editor, "Fix the build");
    await userEvent.click(
      page.getByRole("button", { name: "Queue until Render scenarios reconnects" }),
    );
    expect(waitingOffline(thread.id)).toEqual(["Fix the build"]);

    const notices = page.getByText("Not connected: command not run");
    for (const [index, command] of ["/side why?", "/btw why?", "/feedback slow"].entries()) {
      await replaceDraft(editor, command);
      await userEvent.keyboard("{Enter}");
      expect(waitingOffline(thread.id)).toEqual(["Fix the build"]);
      await expect.element(notices).toHaveLength(index + 1);
      await expect.element(editor).toHaveTextContent(command);
      await expect.element(submit).toBeEnabled();
    }

    await replaceDraft(editor, "/clear");
    await expect.element(submit).toBeEnabled();
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).not.toHaveTextContent("/clear");
    expect(waitingOffline(thread.id)).toEqual(["Fix the build"]);
  }
  await expect
    .element(page.getByText("Your next message starts a fresh session").first())
    .toBeVisible();
  await vi.waitFor(
    () => {
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", text: "Fix the build" }),
      );
      expect(waitingOffline(thread.id)).toEqual([]);
    },
    { timeout: 10_000 },
  );
});

it("a message written offline after /clear starts the fresh session, also after Edit", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("offline-fresh", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openSendTest(thread.id);
  using _delivery = { [Symbol.dispose]: startThreadOutboxDelivery(appAtomRegistry) };
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const queue = page.getByRole("button", { name: "Queue until Render scenarios reconnects" });

  {
    using _outage = await loseConnection();
    await replaceDraft(editor, "/clear");
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).not.toHaveTextContent("/clear");
    await replaceDraft(editor, "Start over");
    await userEvent.click(queue);
    await userEvent.click(page.getByRole("button", { name: "Edit", exact: true }));
    await expect.element(editor).toHaveTextContent("Start over");
    await userEvent.click(queue);
    expect(waitingOffline(thread.id)).toEqual(["Start over"]);
  }
  await vi.waitFor(() => expect(waitingOffline(thread.id)).toEqual([]), { timeout: 10_000 });
  expect(dispatchedCommands()).toContainEqual(
    expect.objectContaining({ type: "message.dispatch", text: "Start over", freshContext: true }),
  );
  await expect
    .element(page.getByText("Your next message starts a fresh session"))
    .not.toBeInTheDocument();
});

it("a dictation that ends in another chat waits offline and leaves that chat's text sendable", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("offline-dictation", 1);
  const other = threadWithHistory("offline-other", 1);
  const actual = await vi.importActual<typeof import("~/speech/useEnvironmentSpeechInput")>(
    "~/speech/useEnvironmentSpeechInput",
  );
  const spoken = Promise.withResolvers<(text: string) => void>();
  using _dictation = vi.mocked(useEnvironmentSpeechInput).mockImplementation((input) => ({
    ...actual.useEnvironmentSpeechInput(input),
    ...(input.ownerKey.includes(thread.id) && {
      blocksSubmission: true,
      submitAfterDictation: spoken.resolve,
    }),
  }));
  using _environment = installFakeEnvironment([thread, other]);
  await using app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const queue = page.getByRole("button", { name: "Queue until Render scenarios reconnects" });

  using _outage = await loseConnection();
  await userEvent.click(queue);
  const finishDictation = await spoken.promise;
  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
    }),
  );
  const editor = page.getByRole("textbox", { name: `Message ${other.title}`, exact: true });
  await replaceDraft(editor, "Typed words");
  await act(() => finishDictation("Spoken words"));
  expect(waitingOffline(thread.id)).toEqual(["Spoken words"]);

  await userEvent.click(queue);
  expect(waitingOffline(other.id)).toEqual(["Typed words"]);
});

it("draws the sync line below an approval that has no row of its own", async () => {
  using _style = applyStylesheet();
  const working = threadWorking("sync-approval");
  const request = pendingRequest("sync-approval", "command", {
    type: "live",
    providerSessionId: ProviderSessionId.make("sync-approval-session"),
  });
  using _environment = installFakeEnvironment([{ ...working, runtimeRequests: [request] }], {
    holdThreadSync: true,
  });
  await using _app = await openSendTest(working.id);
  const approval = page.getByRole("group", { name: "Command approval" });
  const syncing = page.getByText("Syncing messages...");

  await expect.element(approval).toBeVisible();
  await expect.element(syncing).toBeVisible();

  expect((await syncing.findElement()).getBoundingClientRect().top).toBeGreaterThanOrEqual(
    (await approval.findElement()).getBoundingClientRect().bottom,
  );
});

it("offers the restored draft when a send fails while its chat is closed", async () => {
  const thread = threadWithHistory("away-send", 1);
  using _environment = holdMessageDispatch(thread);
  await using app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Recover me{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(true),
  );
  await act(() => app.router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await rejectPendingCommand("Dispatch failed while away");
  await page.getByRole("button", { name: "Open draft" }).click();
  await expect.element(editor).toHaveTextContent("Recover me");
  await expect
    .element(page.getByRole("button", { name: "Submitting message" }))
    .not.toBeInTheDocument();
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(1);
});

it("does not restore a delivered message if the dispatch reply fails after the server echo", async () => {
  const thread = threadWithHistory("confirmed-send", 1);
  using _environment = holdMessageDispatch(thread);
  await using _app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Delivered prompt{Enter}");
  const dispatch = await vi.waitFor(() => {
    const command = dispatchedCommands().find((entry) => entry.type === "message.dispatch");
    if (!command) throw new Error("Waiting for dispatch");
    return command;
  });
  const run = runningRun(thread.id, "confirmed-run", 2, dispatch.messageId);
  const echo = userItem(thread.id, run.id, dispatch.messageId, 2, "Delivered prompt (server)");
  await act(async () => {
    await emitThreadEvent(thread.id, { type: "run.created", payload: run });
    await emitThreadEvent(thread.id, { type: "turn-item.updated", payload: echo });
  });
  const delivered = page.getByRole("region", { name: "Conversation" }).getByText(echo.text);
  await expect.element(delivered, { timeout: 5_000 }).toBeVisible();
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const { sendInFlight } = draftSendState(scopedThreadKey(ref));
  expect(sendInFlight.current).toBe(true);
  await rejectPendingCommand("Lost dispatch reply");
  await vi.waitFor(() => expect(sendInFlight.current).toBe(false));
  await expect.element(delivered).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "").toBe("");
  expect((await editor.findElement()).textContent).not.toContain("Delivered prompt");
  await expect.element(page.getByText("Lost dispatch reply")).not.toBeInTheDocument();
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = holdMessageDispatch(thread);
  await using _app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect
    .element(page.getByRole("region", { name: "Conversation" }).getByText("Failed prompt"))
    .toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect((await editor.findElement()).textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("opening a thread or returning to the window on a touch tablet does not focus the composer", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const first = threadWithHistory("thread-29469-a", 1);
  const second = threadWithHistory("thread-29469-b", 1);
  using _environment = installFakeEnvironment([first, second]);
  // iPad Pro 11 in landscape: the desktop layout, above max-sm.
  await page.viewport(1194, 834);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  // Fake frames hold the next thread entry's focus frame until the test advances it.
  using _timers = fakeTimers();
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
    }),
  );
  await expect.element(page.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  vi.advanceTimersToNextFrame();
  // Focusing the editor raises the on-screen keyboard, which shrinks the page on iPadOS.
  await expect.element(composer).not.toHaveFocus();

  // ChatView waits two frames after window focus before refocusing the composer.
  window.dispatchEvent(new FocusEvent("focus"));
  vi.advanceTimersToNextFrame();
  vi.advanceTimersToNextFrame();
  await expect.element(composer).not.toHaveFocus();
});

it("a mounted thread view lets go of the thread structures it has replaced", async () => {
  // Items are shared with the fixture, so a reopen's snapshot also carries the earlier updates.
  const history = threadWithHistory("updated", 3);
  const items = [...history.items];
  const updated = { ...history, items };
  const other = threadWithHistory("other", 3);
  using _environment = installFakeEnvironment([updated, other]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const open = async (threadId: ThreadId, text: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId },
      }),
    );
    await expect.element(page.getByText(text).first()).toBeVisible();
  };
  const structureAtom = environmentThreadDetails.quietThreadAtom(
    scopeThreadRef(ENVIRONMENT_ID, updated.id),
  );

  // Each round, a new answer arrives while the thread is shown, then the user switches away.
  const shown: Array<WeakRef<object>> = [];
  await open(other.id, "Answer 2 for other.");
  for (let round = 0; round < 6; round++) {
    await open(updated.id, round === 0 ? "Answer 2 for updated." : `Update ${round - 1}.`);
    const update = assistantItem(
      updated.id,
      RunId.make("updated-run-2"),
      `updated-update-${round}`,
      6 + round,
      `Update ${round}.`,
    );
    items.push(update);
    await act(() => emitThreadEvent(updated.id, { type: "turn-item.updated", payload: update }));
    await expect.element(page.getByText(`Update ${round}.`)).toBeVisible();
    shown.push(new WeakRef(appAtomRegistry.get(structureAtom)!.projection));
    await open(other.id, "Answer 2 for other.");
  }
  await cdp().send("HeapProfiler.collectGarbage");

  // The thread keeps its latest structure, and the timeline may remember the one before it.
  const kept = shown.slice(0, -2).flatMap((structure, round) => (structure.deref() ? [round] : []));
  expect(kept).toEqual([]);
});

it("a shortcut conditioned on rightPanelOpen sees the thread's open right panel", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-panel-shortcut", 1);
  using _environment = installFakeEnvironment([thread], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "ctrl+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
        { key: "ctrl+t", command: "rightPanel.toggle", when: "!rightPanelOpen" },
      ]),
    ),
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await page.getByRole("button", { name: /^Files/ }).click();
  await composer.click();
  await userEvent.keyboard("{Control>}t{/Control}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("selecting a side-chat tab focuses that side chat's composer", async () => {
  const parent = threadWithHistory("focus-parent", 1);
  // The shell loaded by the file's first test stays; a family read serves side chats added later.
  const sideChat = (name: string) => ({
    ...threadWithHistory(name, 1),
    sideChatOf: parent.id,
    olderSettled: true as const,
  });
  const side = sideChat("focus-side");
  const otherSide = sideChat("focus-other-side");
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side, otherSide]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, otherSide.id);
  useRightPanelStore.getState().openThread(parentRef, side.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  const mainEditor = screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(sideEditor).toBeVisible();
  await userEvent.click(mainEditor);
  await userEvent.keyboard("main draft");

  await userEvent.click(screen.getByRole("button", { name: otherSide.title, exact: true }));
  const otherEditor = screen.getByRole("textbox", {
    name: `Message ${otherSide.title}`,
    exact: true,
  });
  await expect.element(otherEditor).toHaveFocus();
  await userEvent.keyboard("other draft");
  await expect.element(otherEditor).toHaveTextContent("other draft");

  await userEvent.click(screen.getByRole("button", { name: side.title, exact: true }));
  await expect.element(sideEditor).toHaveFocus();
  await expect.element(mainEditor).toHaveTextContent("main draft");
});

it("a side chat opened as its own page is headed by its name in the UI language", async () => {
  using _ukrainian = inUkrainian({ "Side chat": "Бічний чат" });
  const parent = threadWithHistory("named-parent", 1);
  const side = {
    ...threadWithHistory("named-side", 1),
    title: "Side chat",
    sideChatOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, side]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${side.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(screen.getByRole("textbox", { name: "Message Бічний чат", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Бічний чат" })).toBeVisible();
});

it("a subagent tab shows its read-only bar under no header of its own", async () => {
  const parent = threadWithHistory("subagent-parent", 1);
  const subagent = {
    ...threadWithHistory("subagent-child", 1),
    providerSubagentOf: parent.id,
    olderSettled: true as const,
  };
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([parent, subagent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  useRightPanelStore.getState().openThread(parentRef, subagent.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const pane = screen.getByTestId("side-thread-pane");
  // No header of its own: the tab names it, and only a side chat has actions to put in one.
  await expect.element(pane.getByRole("heading", { name: subagent.title })).not.toBeInTheDocument();
  await expect.element(pane.getByText("Runs on its own")).toBeVisible();
  await expect.element(pane.getByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${subagent.title}`, exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("textbox", { name: `Message ${parent.title}`, exact: true }))
    .toBeVisible();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    (await editor.findElement()).dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("opening Settings without a page event closes the composer model picker and permissions menu", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-29219");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-29219"),
    });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  // The desktop menu's open-settings accelerator navigates with no key or pointer event in the page.
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByRole("region", { name: "Settings content" })).toBeVisible();
  await expect.element(search).not.toBeInTheDocument();

  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId } }));
  const permissionsTrigger = document.querySelector<HTMLElement>(
    "[data-chat-provider-model-picker]",
  );
  if (!permissionsTrigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(permissionsTrigger);
  const permissions = page.getByText("Allow commands and edits without prompts.").last();
  await expect.element(permissions).toBeVisible();
  await act(() => router.navigate({ to: "/settings" }));
  await expect.element(page.getByRole("region", { name: "Settings content" })).toBeVisible();
  await expect.element(permissions).not.toBeInTheDocument();
});
