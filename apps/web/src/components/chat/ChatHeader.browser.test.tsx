import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import { render, stubGlobal } from "../../../test/render";
import "~/index.css";
import { PopoverCreateHandle } from "../ui/popover";
import { ThreadVitalsStrip } from "./ThreadVitalsStrip";
import { ChatHeader } from "./ChatHeader";

function header(title: string, { storedTitle = title, withParent = false } = {}) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        storedThreadTitle={storedTitle}
        isServerThread
        activeProject={null}
        parentThreadLink={
          withParent ? { threadId: ThreadId.make("parent"), title: "Origin" } : null
        }
        activeThreadLinkOrigin={withParent ? "Work" : null}
        onOpenThread={() => {}}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await screen.getByText("Outside rename").click();

    await expect.element(input).not.toBeInTheDocument();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    expect(persisted.title).toBe("My edited title");
  },
);

it("renames a side chat from its stored name, not the translated one it shows", async () => {
  persisted.title = "Side chat";
  await using screen = await render(header("Бічний чат", { storedTitle: persisted.title }));
  await screen.getByRole("button", { name: "Thread actions for Бічний чат" }).dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await expect.element(input).toHaveValue("Side chat");
  await input.click();
  await userEvent.keyboard("{End} auth{Enter}");
  await expect.element(input).not.toBeInTheDocument();
  expect(persisted.title).toBe("Side chat auth");
});

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).toEqual([true]);
});

it("keeps breadcrumb targets apart, collapsing the parent before paint and preserving the origin during rename", async () => {
  await using screen = await render(
    <div style={{ width: 340 }}>{header("A", { withParent: true })}</div>,
  );
  const parent = screen.getByRole("button", { name: "Open parent thread: Origin" }).element();
  const title = screen.getByRole("button", { name: "Thread actions for A" });
  const origin = screen.getByText("From Work");
  expect(parent.querySelector("[data-parent-breadcrumb-ellipsis]")).toBeVisible();
  const parentBox = parent.getBoundingClientRect();
  const titleBox = title.element().getBoundingClientRect();
  for (const box of [parentBox, titleBox]) {
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
  }
  expect(titleBox.left).toBeGreaterThan(parentBox.right);
  const before = origin.element().getBoundingClientRect();
  expect(before.left - titleBox.right).toBeGreaterThanOrEqual(6);
  await title.getByRole("heading").dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("A longer title");
  const inputWidth = input.element().getBoundingClientRect().width;
  expect(inputWidth).toBeGreaterThanOrEqual(160);
  expect(inputWidth).toBe(input.element().closest("li")!.getBoundingClientRect().width);
  expect(origin.element().getBoundingClientRect().toJSON()).toEqual(before.toJSON());
  expect(origin.element()).not.toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(origin.element()).toBeVisible();
  expect(origin.element().getBoundingClientRect().toJSON()).toEqual(before.toJSON());
});

it("keeps context pressure visible in a 500px split", async () => {
  await using screen = await render(
    <div className="@container/chat-header" style={{ width: 500 }}>
      <ThreadVitalsStrip
        environmentId={EnvironmentId.make("environment")}
        gitCwd={null}
        isGitRepo={false}
        pullRequests={[]}
        contextUsedPercentage={91}
        handle={PopoverCreateHandle()}
      />
    </div>,
  );
  await expect.element(screen.getByText("91% context")).toBeVisible();
});
