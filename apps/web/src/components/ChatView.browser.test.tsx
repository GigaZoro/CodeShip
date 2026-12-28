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
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderUploadFeedbackError,
  RunId,
  ThreadId,
  WS_METHODS,
  type IssueDetail,
  type IssueSummary,
  type IssueRef,
  type OrchestrationV2ProviderThread,
  type ProviderUploadFeedbackInput,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent, type Locator } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { draftFanoutSelectionsAtom, draftSendState } from "~/components/chat/chatViewSend";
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
import { environmentThreadDetails } from "~/state/threads";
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
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {
  message: Schema.String,
}) {}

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
    const isCompleted = input.key === completed.key;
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
        linkedPullRequests: !isCompleted,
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
      body: isCompleted
        ? ""
        : Array.from({ length: 40 }, (_, index) => `Reproduction step ${index + 1}`).join("\n\n"),
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: isCompleted
        ? []
        : [
            {
              repository: "pingdotgg/t3code",
              number: 124,
              url: "https://github.com/pingdotgg/t3code/pull/124",
              title: "Fix keyboard shortcuts",
              state: "open",
              isDraft: false,
              closesIssue: false,
            },
          ],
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
  const linkedPr = page.getByRole("button", { name: /Fix keyboard shortcuts/ });
  const issueScroller = async () =>
    (await linkedPr.findElement()).closest<HTMLElement>("[data-pull-request-summary-scroll]")!;
  const prRow = await linkedPr.findElement();
  await expect.element(page.getByText("Reproduction step 40", { exact: true })).toBeVisible();
  prRow.scrollIntoView({ block: "center" });
  const issueScrollTop = (await issueScroller()).scrollTop;
  expect(issueScrollTop).toBeGreaterThan(0);
  await userEvent.click(linkedPr);
  await expect.element(linkedPr).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: issue.key, exact: true }));
  await vi.waitFor(async () => expect((await issueScroller()).scrollTop).toBe(issueScrollTop));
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
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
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
    expect(document.body.textContent).toContain("Stashed machines can't go in an answer"),
  );
  expect(usePromptStashStore.getState().entries).toHaveLength(1);
  usePromptStashStore.getState().takeEntry("stash-late-question");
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
    Effect.fail(new LaunchRefused({ message: "Refused" })),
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

const sentMessages = () =>
  dispatchedCommands().filter((command) => command.type === "message.dispatch");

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
  await expect.element(page.getByText(/Dispatch failed while away/)).toBeVisible();
  await page.getByRole("button", { name: "Open draft" }).click();
  await expect.element(editor).toHaveTextContent("Recover me");
  await expect
    .element(page.getByRole("button", { name: "Submitting message" }))
    .not.toBeInTheDocument();
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(1);
});

it("shows the failure reason in the Message not sent toast when a new draft is kept (AB#20442)", async () => {
  const thread = threadWithHistory("kept-draft-reason", 1);
  using _environment = holdMessageDispatch(thread);
  await using app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Original message{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(true),
  );
  // Typing a new draft while the previous send is still in flight keeps the new draft on failure.
  await userEvent.keyboard("Follow-up draft");
  await expect.element(editor).toHaveTextContent("Follow-up draft");
  await act(() => app.router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  await rejectPendingCommand("Auto needs a verified route for this account and model.");
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect
    .element(
      page.getByText(
        /Auto needs a verified route for this account and model\. Your new draft was kept\. Copy the failed message to send it again\./,
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Copy message" })).toBeVisible();
  await page.getByRole("button", { name: "Open draft" }).click();
  await expect.element(editor).toHaveTextContent("Follow-up draft");
});

it("offers each restored draft when sends fail in two closed chats (AB#20442)", async () => {
  const threads = [threadWithHistory("away-first", 1), threadWithHistory("away-second", 1)];
  using _environment = holdMessageDispatch(...threads);
  await using app = await openSendTest(threads[0]!.id);
  for (const [index, thread] of threads.entries()) {
    await act(() =>
      app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await userEvent.click(page.getByTestId("composer-editor"));
    await userEvent.keyboard(`Message ${index}{Enter}`);
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(index + 1));
  }
  await act(() => app.router.navigate({ to: "/settings/general" }));
  await rejectPendingCommand("First failure");
  await rejectPendingCommand("Second failure");

  const openDrafts = page
    .getByRole("region", { name: "Notifications" })
    .getByRole("button", { name: "Open draft" });
  await vi.waitFor(() => expect(openDrafts.elements()).toHaveLength(2));
});

it("keeps the reason of every send that fails after leaving the same chat (AB#20442)", async () => {
  const thread = threadWithHistory("away-twice", 1);
  using _environment = holdMessageDispatch(thread);
  await using app = await openSendTest(thread.id);
  const notices = page.getByRole("region", { name: "Notifications" });
  for (const [index, reason] of ["First reason", "Second reason"].entries()) {
    await act(() =>
      app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      }),
    );
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await userEvent.click(page.getByTestId("composer-editor"));
    await userEvent.keyboard(`Message ${index}{Enter}`);
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(index + 1));
    await act(() => app.router.navigate({ to: "/settings/general" }));
    await rejectPendingCommand(reason);
    await expect.element(notices.getByText(new RegExp(reason))).toBeVisible();
  }

  await expect.element(notices.getByText(/First reason/)).toBeVisible();
});

it("keeps every failed message copyable when sends fail one after another (AB#20442)", async () => {
  const thread = threadWithHistory("two-failed-sends", 1);
  using _environment = holdMessageDispatch(thread);
  using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await using _app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  const failSend = async (nextDraft: string) => {
    const sent = sentMessages().length;
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(sent + 1));
    await userEvent.keyboard(nextDraft);
    await rejectPendingCommand("Dispatch failed");
  };

  await userEvent.keyboard("First message");
  await failSend("Second message");
  const copyButtons = page
    .getByRole("region", { name: "Notifications" })
    .getByRole("button", { name: "Copy message" });
  await vi.waitFor(() => expect(copyButtons.elements()).toHaveLength(1));
  await failSend("Third message");
  await vi.waitFor(() => expect(copyButtons.elements()).toHaveLength(2));

  for (const button of copyButtons.elements()) await userEvent.click(button);
  expect(writeText.mock.calls.map(([text]) => text).toSorted()).toEqual([
    "First message",
    "Second message",
  ]);
});

it("keeps the reason of every failed image-only message (AB#20442)", async () => {
  const thread = threadWithHistory("two-failed-images", 1);
  using _environment = holdMessageDispatch(thread);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openSendTest(thread.id);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  const draftImages = () =>
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.images ?? [];
  const pasteImage = async () => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    (await editor.findElement()).dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => expect(draftImages()).toHaveLength(1));
  };
  const notices = page.getByRole("region", { name: "Notifications" });

  await userEvent.click(editor);
  await pasteImage();
  for (const [index, reason] of ["First reason", "Second reason"].entries()) {
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(index + 1));
    expect(draftImages()).toHaveLength(0);
    await pasteImage();
    await rejectPendingCommand(reason);
    await expect.element(notices.getByText(new RegExp(reason))).toBeVisible();
  }

  await expect.element(notices.getByText(/First reason/)).toBeVisible();
});

const GIT_SNAPSHOT = {
  _tag: "snapshot",
  local: {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  },
  remote: null,
} as const;

/** Saves a draft that starts a background thread on one selected model. */
function addBackgroundDraft(name: string, prompt: string) {
  const draftId = DraftId.make(`draft-background-${name}`);
  const threadId = ThreadId.make(`thread-background-${name}`);
  const store = useComposerDraftStore.getState();
  // One logical project keeps one draft, so each draft gets its own.
  store.setLogicalProjectDraftThreadId(
    `background-${draftId}`,
    scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
    draftId,
    { threadId, branch: "main" },
  );
  store.setPrompt(draftId, prompt);
  appAtomRegistry.set(
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId))),
    [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" }],
  );
  return { draftId, prompt };
}

async function openBackgroundDraft(draftId: DraftId) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  // A send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  return { router, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
}

it("keeps every failed background prompt restorable (AB#20442)", async () => {
  using _environment = installFakeEnvironment([], { vcsSnapshot: GIT_SNAPSHOT });
  using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused({ message: "Refused" })),
  );
  const drafts = ["first", "second"].map((name) => addBackgroundDraft(name, `The ${name} prompt`));
  await using app = await openBackgroundDraft(drafts[0]!.draftId);
  const editor = page.getByTestId("composer-editor");

  for (const [index, { draftId, prompt }] of drafts.entries()) {
    await act(() => app.router.navigate({ to: "/draft/$draftId", params: { draftId } }));
    await expect.element(editor).toHaveTextContent(prompt);
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(index + 1));
  }
  await act(() => app.router.navigate({ to: "/settings/general" }));
  await expect
    .element(page.getByRole("heading", { name: "Time format", exact: true }))
    .toBeVisible();
  launch.release();

  const restoreButtons = page
    .getByRole("region", { name: "Notifications" })
    .getByRole("button", { name: "Restore prompt" });
  await vi.waitFor(() => expect(restoreButtons.elements()).toHaveLength(2));
});

it("keeps the reason, thread and retry of each overlapping background send (AB#20442)", async () => {
  using _environment = installFakeEnvironment([], { vcsSnapshot: GIT_SNAPSHOT });
  using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const held = Promise.withResolvers<void>();
  const launches: Array<{ threadId: ThreadId; initialMessage: { text: string } }> = [];
  using _launch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    (input: (typeof launches)[number]) => {
      launches.push(input);
      return Effect.promise(() => held.promise).pipe(
        Effect.andThen(
          Effect.fail(
            new LaunchRefused({ message: `No worktree for ${input.initialMessage.text}` }),
          ),
        ),
      );
    },
  );
  const { draftId } = addBackgroundDraft("overlapping", "Alpha");
  await using app = await openBackgroundDraft(draftId);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Alpha");
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  await expect.element(editor).not.toHaveTextContent("Alpha");
  await userEvent.keyboard("Beta{Enter}");
  await vi.waitFor(() => expect(launches).toHaveLength(2));
  held.resolve();

  const notice = (text: string) =>
    page
      .getByRole("region", { name: "Notifications" })
      .getByRole("dialog")
      .filter({ hasText: text });
  // Without the stylesheet, stacked notices and the dialog's backdrop cover the buttons.
  const press = async (surface: Locator, name: string) =>
    ((await surface.getByRole("button", { name }).findElement()) as HTMLElement).click();
  const allowRetry = async (text: string) => {
    await press(notice(text), "Allow retry");
    await press(page.getByRole("alertdialog"), "Confirm");
    await expect.element(notice(text)).not.toBeInTheDocument();
  };
  const opened: string[] = [];
  app.router.subscribe("onBeforeNavigate", (event) => opened.push(event.toLocation.pathname));
  for (const [index, prompt] of ["Alpha", "Beta"].entries()) {
    await press(notice(`No worktree for ${prompt}`), "Open thread");
    await vi.waitFor(() => expect(opened.at(-1)).toContain(launches[index]!.threadId));
  }
  await act(() => app.router.navigate({ to: "/draft/$draftId", params: { draftId } }));

  const resend = async () => {
    await expect.element(editor).toHaveTextContent("Beta");
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
  };
  await allowRetry("No worktree for Alpha");
  await resend();
  const blocked = "No worktree for Beta. The previous request may have started";
  await expect.element(notice(blocked)).toBeInTheDocument();
  expect(launches).toHaveLength(2);
  await allowRetry(blocked);
  await resend();
  await vi.waitFor(() => expect(launches).toHaveLength(3));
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
  using _environment = installFakeEnvironment([thread]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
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
  await userEvent.keyboard("{Meta>}t{/Meta}");
  await expect.element(page.getByRole("menuitem", { name: /Files/ })).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
});

it("Cmd+W closes the selected right-panel tabs together", async () => {
  await page.viewport(1280, 800);
  const thread = threadWithHistory("thread-close-selected-tabs", 1);
  using _environment = installFakeEnvironment([thread]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.openFile(threadRef, "notes.md");
  panels.openFile(threadRef, "routes.ts");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const tab = (name: string) => page.getByRole("button", { name, exact: true });
  await userEvent.click(tab("notes.md"), { modifiers: ["Shift"] });
  await expect.element(tab("notes.md")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Meta>}w{/Meta}");
  await expect.element(tab("notes.md")).not.toBeInTheDocument();
  await expect.element(tab("routes.ts")).not.toBeInTheDocument();
  await expect.element(tab("Diff")).toHaveAttribute("aria-pressed", "true");

  await userEvent.keyboard("{Meta>}w{/Meta}");
  await expect.element(tab("Diff")).not.toBeInTheDocument();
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

it("/feedback with a pending reply runs as feedback and keeps the reply when the upload fails", async () => {
  const history = threadWithHistory("feedback-reply", 1);
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  // Without an active provider thread, `/feedback` asks for a first message instead.
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-feedback"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: null,
    appThreadId: history.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  const thread = { ...history, providerThreads: [providerThread] };
  // The upload queues behind the thread's visit command, which must be answered.
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const uploads: ProviderUploadFeedbackInput[] = [];
  using _upload = answerRpc(
    WS_METHODS.providerUploadFeedback,
    (input: ProviderUploadFeedbackInput) => {
      uploads.push(input);
      return Effect.fail(new ProviderUploadFeedbackError({ threadId: input.threadId }));
    },
  );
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
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  const replyBar = page.getByText("Replying to", { exact: true }).first();
  await expect.element(replyBar).toBeVisible();
  const running = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop agent" })).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("/feedback slow");
  // Pressing it runs feedback, so it does not offer to steer the running turn.
  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() => expect(uploads).toEqual([{ threadId: thread.id, reason: "slow" }]));
  await expect
    .element(page.getByText("Could not send feedback to OpenAI", { exact: false }).first())
    .toBeVisible();
  // The failure outranks the reply, which waits behind the notice count.
  await page.getByRole("button", { name: "+1 more notice" }).click();
  const otherNotices = page.getByRole("dialog", { name: "Other notices" });
  await expect.element(otherNotices.getByText("Replying to", { exact: true })).toBeVisible();
  expect((await editor.findElement()).textContent).toBe("");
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

async function renderRunningThread(name: string) {
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const running = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(thread.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop agent" })).toBeVisible();
  return {
    editor: page.getByTestId("composer-editor"),
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("/clear after an unresolved context reference shows plain send during a running turn", async () => {
  await using view = await renderRunningThread("clear-dangling-reference");
  await userEvent.click(view.editor);
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "[Reply](t3-context://v1/response/response_gone) ");
  (await view.editor.findElement()).dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
  await insertText("/clear ");

  // Enter strips the reference and runs `/clear` locally, so it must not offer to steer.
  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByText("Your next message starts a fresh session").first())
    .toBeVisible();
});

it("/clear with a still-compressing image offers to steer or queue during a running turn", async () => {
  await using view = await renderRunningThread("clear-compressing-image");
  const compressed = Promise.withResolvers<void>();
  compression.gate = compressed.promise;
  using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
  using _uploads = acceptAttachmentUploads();
  await userEvent.click(view.editor);
  await insertText("/clear ");
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  (await view.editor.findElement()).dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );

  // Enter waits for the image and sends `/clear` with it to the agent, not as a local command.
  await expect.element(page.getByRole("button", { name: /^(Steer|Queue) message$/ })).toBeVisible();
  compressed.resolve();
});

it("picking /clear while editing a queued message does not arm a fresh session", async () => {
  const name = "clear-queued-edit";
  const history = threadWithHistory(name, 2);
  const thread = {
    ...history,
    runs: [
      { ...history.runs[0]!, status: "running" as const, completedAt: null },
      { ...history.runs[1]!, status: "queued" as const, startedAt: null, completedAt: null },
    ],
    items: history.items.filter((item) => item.id !== `${name}-assistant-1`),
  };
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
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("/");
  await expect.element(page.getByRole("option", { name: /^\/model/ })).toBeVisible();

  // The queued edit owns the composer, as on mobile, so /clear must not arm the next send.
  expect(page.getByRole("option", { name: /^\/clear/ }).query()).toBeNull();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await expect
    .element(page.getByText("Your next message starts a fresh session"))
    .not.toBeInTheDocument();
});
