import "~/index.css";
import { StrictMode } from "react";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext, type DetailsCardMeasurement } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-a"),
};
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup({ columnOpen = true }: { columnOpen?: boolean } = {}) {
  useRightPanelStore.setState({
    threadPanelVisibilityByThreadKey: {},
    threadPanelInlineOpen: columnOpen,
  });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const popoverOpen = (threadRef: ScopedThreadRef) =>
  selectThreadPanelOpen(useRightPanelStore.getState(), threadRef, "popover", false);

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  measureDetailsCard = () => {},
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px. */
  rows?: number;
  measureDetailsCard?: (measurement: DetailsCardMeasurement) => void;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          registerTimeline: () => {},
          measureDetailsCard,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          isDraft={false}
          anchor={fixture.anchor}
          handle={fixture.handle}
        >
          <p style={{ height: rows * 100 }}>Details for {threadRef.threadId}</p>
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("stays open once opened", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelPopoverOpen(threadB, true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(popoverOpen(threadB)).toBe(true);
});

it("closes a popup left open when the card switches inline, and reopens from the flag", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelPopoverOpen(threadB, open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await setOpen(false);

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("does not reopen the popover when the card returns from inline mode", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelPopoverOpen(threadB, true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  expect(popoverOpen(threadB)).toBe(false);
});

it("floats over the chat while the column is closed, keeps focus inside and closes on Escape", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1000, 600);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  using fixture = setup({ columnOpen: false });
  fixture.anchor.current.style.height = "240px";
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={10} />,
  );
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();

  await act(() => useRightPanelStore.getState().setThreadPanelPopoverOpen(threadB, true));
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("Details for thread-b")).toBeVisible();
  await vi.waitFor(() => {
    const bounds = dialog.element().getBoundingClientRect();
    expect(bounds.height).toBeLessThanOrEqual(600 - fixture.anchor.current.offsetHeight);
    expect(bounds.bottom).toBeLessThanOrEqual(600);
  });
  await userEvent.tab();
  await userEvent.tab();
  expect(dialog.element().contains(document.activeElement)).toBe(true);

  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(popoverOpen(threadB)).toBe(false);
});

it("removes the leaving thread's popup on a thread switch", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelPopoverOpen(threadB, true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadA} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await expect.element(page.getByText("Details for thread-a")).not.toBeInTheDocument();
});

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelPopoverOpen(threadB, open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("reports the card's height to the canvas each time its content grows, even past the column", async () => {
  using fixture = setup();
  const reported: number[] = [];
  const measureDetailsCard = (card: DetailsCardMeasurement) =>
    reported.push(card.fullContentHeight);
  await using screen = await render(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      rows={2}
      measureDetailsCard={measureDetailsCard}
    />,
  );
  await vi.waitFor(() => expect(reported.at(-1)).toBeGreaterThanOrEqual(200));

  await screen.rerender(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      rows={6}
      measureDetailsCard={measureDetailsCard}
    />,
  );
  await vi.waitFor(() => expect(reported.at(-1)).toBeGreaterThanOrEqual(600));

  await screen.rerender(
    <Card
      threadRef={threadB}
      inline
      fixture={fixture}
      rows={8}
      measureDetailsCard={measureDetailsCard}
    />,
  );
  await vi.waitFor(() => expect(reported.at(-1)).toBeGreaterThanOrEqual(800));
});

it("keeps the repository list reachable after Show more expands it", async () => {
  using fixture = setup();
  for (let index = 1; index <= 30; index++) {
    useThreadRepositoryPinsStore
      .getState()
      .pin(threadB, { repositoryPath: `/repos/repo-${index}`, name: `repo-${index}` });
  }
  await using _screen = await render(
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          registerTimeline: () => {},
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadB}
          isDraft={false}
          anchor={fixture.anchor}
          handle={fixture.handle}
        >
          <ThreadRepositorySections
            environmentId={threadB.environmentId}
            threadId={threadB.threadId}
            projectId={ProjectId.make("project")}
            isServerThread={false}
            threadCwd="/repos"
            taskFolder={null}
            reachesTracked
            onTaskFolderChange={() => {}}
            explainsEmpty={false}
            showActions={false}
          />
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>,
  );
  await page.getByRole("button", { name: "Show 26 more" }).click();

  await expect.element(page.getByRole("button", { name: "Show fewer" })).toBeVisible();
});
