import { RegistryContext } from "@effect/atom-react";
import {
  applyCommandOutputFrame,
  type CommandOutputView,
  EMPTY_COMMAND_OUTPUT,
} from "@t3tools/client-runtime/state/command-output";
import {
  EnvironmentId,
  type OrchestrationV2CommandOutputFrame,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { useCommandOutputHeightStore } from "~/commandOutputHeightStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { CommandOutputPanel, CommandOutputPeek } from "./CommandOutputPanel";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const itemId = TurnItemId.make("command-1");

type OutputResult = AsyncResult.AsyncResult<CommandOutputView, unknown>;

function view(frame: Omit<OrchestrationV2CommandOutputFrame, "kind">): CommandOutputView {
  return applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, { kind: "replace", ...frame });
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index}`).join("\n");
}

function outputAtom(initial: CommandOutputView) {
  return Atom.make<OutputResult>(AsyncResult.success(initial));
}

function renderPanel(
  atom: ReturnType<typeof outputAtom>,
  extra: Partial<ComponentProps<typeof CommandOutputPanel>> = {},
) {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="font-mono text-xs whitespace-pre-wrap">
        <CommandOutputPanel
          environmentId={environmentId}
          threadId={threadId}
          itemId={itemId}
          source={() => atom}
          command="pnpm test --filter web"
          receipt="2.1s · 40 lines"
          {...extra}
        />
      </div>
    </RegistryContext.Provider>,
  );
}

function outputScroller(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>("[data-command-output-height]")!;
}

function isAtBottom(element: HTMLElement): boolean {
  return element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
}

/** Heights persist per thread, so a test that changes one forgets it when it ends. */
function rememberedHeights(): Disposable {
  return { [Symbol.dispose]: () => useCommandOutputHeightStore.setState({ byThreadKey: {} }) };
}

describe("CommandOutputPanel", () => {
  it("heads the cell with the command and receipt, and marks the lines a long output dropped", async () => {
    await using screen = await renderPanel(
      outputAtom(
        view({
          text: "head 0\nhead 1\ntail 0\ntail 1",
          truncated: true,
          running: false,
          omitted: { afterLine: 2, lines: 12 },
        }),
      ),
    );

    await expect.element(screen.getByText("$ pnpm test --filter web")).toBeVisible();
    await expect.element(screen.getByText("2.1s · 40 lines")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy output" })).toBeVisible();
    await expect.element(screen.getByText("12 lines not shown")).toBeVisible();
    const text = outputScroller(screen.container).textContent ?? "";
    expect(text.indexOf("head 1")).toBeLessThan(text.indexOf("12 lines not shown"));
    expect(text.indexOf("12 lines not shown")).toBeLessThan(text.indexOf("tail 0"));
  });

  it("keeps sticky actions outside the work group fade and clear of long receipts", async () => {
    await using screen = await renderPanel(
      outputAtom(view({ text: lines(80), truncated: false, running: false })),
      { receipt: "Long receipt ".repeat(8) },
    );
    const toolbar = screen.getByRole("toolbar").element();
    const scroller = screen.container;
    scroller.style.cssText =
      "width:320px;height:100px;overflow:auto;--fade-size:24px;--work-group-header-inset:var(--fade-size)";
    scroller.scrollTop = 50;
    const bounds = scroller.getBoundingClientRect();
    const actions = toolbar.getBoundingClientRect();
    expect.soft(actions.top).toBeGreaterThanOrEqual(bounds.top + 24);
    expect(actions.right).toBeLessThanOrEqual(bounds.right);
  });

  it("names a command that printed nothing in the cell header", async () => {
    await using screen = await renderPanel(
      outputAtom(view({ text: "", truncated: false, running: false })),
    );

    await expect.element(screen.getByText("$ pnpm test --filter web")).toBeVisible();
    await expect.element(screen.getByText("2.1s · 40 lines")).toBeVisible();
    await expect.element(screen.getByText("No output.")).toBeVisible();
  });

  it("steps the height through the panel, most of the window and five lines, and remembers it for the thread", async () => {
    using _heights = rememberedHeights();
    const atom = outputAtom(view({ text: lines(200), truncated: false, running: false }));
    {
      await using first = await renderPanel(atom);
      const scroller = () => outputScroller(first.container);
      expect(scroller().dataset.commandOutputHeight).toBe("panel");

      await first.getByRole("button", { name: "Show more output" }).click();
      expect(scroller().dataset.commandOutputHeight).toBe("tall");
      await first.getByRole("button", { name: "Show 5 lines of output" }).click();
      expect(scroller().dataset.commandOutputHeight).toBe("lines");
      const lineHeight = Number.parseFloat(getComputedStyle(scroller()).lineHeight);
      expect(scroller().clientHeight).toBeLessThanOrEqual(Math.ceil(lineHeight * 5));
    }

    await using second = await renderPanel(atom);
    expect(outputScroller(second.container).dataset.commandOutputHeight).toBe("lines");
  });

  it("keeps a long output inside the window at its tallest so its header stays reachable", async () => {
    using _heights = rememberedHeights();
    // Timeline cells sit in the work group's own scroller, which a sticky header cannot escape.
    useCommandOutputHeightStore.getState().setHeight({ environmentId, threadId }, "tall");
    await using screen = await renderPanel(
      outputAtom(view({ text: lines(2_000), truncated: false, running: false })),
    );
    const scroller = outputScroller(screen.container);
    expect(scroller.dataset.commandOutputHeight).toBe("tall");

    expect(scroller.getBoundingClientRect().height).toBeLessThan(window.innerHeight);
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    await expect.element(screen.getByRole("button", { name: "Copy output" })).toBeInViewport();
  });

  it("offers a jump to the latest output once the reader scrolls up and more arrives", async () => {
    const atom = outputAtom(view({ text: lines(200), truncated: false, running: true }));
    await using screen = await renderPanel(atom);
    const scroller = outputScroller(screen.container);
    await vi.waitFor(() => expect(isAtBottom(scroller)).toBe(true));

    scroller.scrollTop = 0;
    await act(() => scroller.dispatchEvent(new Event("scroll")));
    await act(() =>
      appAtomRegistry.set(
        atom,
        AsyncResult.success(view({ text: lines(220), truncated: false, running: true })),
      ),
    );
    expect(scroller.scrollTop).toBe(0);

    await screen.getByRole("button", { name: "Jump to latest" }).click();
    expect(isAtBottom(scroller)).toBe(true);
    await expect
      .element(screen.getByRole("button", { name: "Jump to latest" }))
      .not.toBeInTheDocument();
  });

  it("finds text in the output and steps through the matches", async () => {
    await using screen = await renderPanel(
      outputAtom(view({ text: "WARN one\nok\nwarn two", truncated: false, running: false })),
    );

    await screen.getByRole("button", { name: "Find in output" }).click();
    const input = screen.getByRole("searchbox", { name: "Find in output" });
    await input.fill("warn");
    await expect.element(screen.getByText("1 of 2")).toBeVisible();
    await act(() =>
      input.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    await expect.element(screen.getByText("2 of 2")).toBeVisible();
    expect(screen.container.querySelectorAll("mark[data-match]")).toHaveLength(2);

    await act(() =>
      input.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    await expect.element(screen.getByRole("searchbox")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Find in output" }).element(),
    );
  });

  it("shows only error lines when filtered, and opens a path the output names", async () => {
    const onOpenFile = vi.fn();
    await using screen = await renderPanel(
      outputAtom(
        view({
          text: "compiling\nsrc/a.ts:3:1 error TS2304: Cannot find name\nok",
          truncated: false,
          running: false,
        }),
      ),
      { onOpenFile },
    );

    await screen.getByRole("button", { name: "Show only error lines" }).click();
    const text = outputScroller(screen.container).textContent ?? "";
    expect(text).toContain("error TS2304");
    expect(text).not.toContain("compiling");

    await screen.getByRole("button", { name: "src/a.ts:3:1" }).click();
    expect(onOpenFile).toHaveBeenCalledWith("src/a.ts", 3);
  });
});

describe("CommandOutputPeek", () => {
  it("shows a running command's last five lines in a height reserved before output arrives", async () => {
    const atom = outputAtom(view({ text: "", truncated: false, running: true }));
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <CommandOutputPeek
          environmentId={environmentId}
          threadId={threadId}
          itemId={itemId}
          source={{
            detail: () => Atom.make(AsyncResult.initial()),
            withholdsFileDiffs: false,
            commandOutput: () => atom,
          }}
        />
        <div data-testid="next-row">next</div>
      </RegistryContext.Provider>,
    );
    const nextRow = screen.getByTestId("next-row").element();
    const reservedTop = nextRow.getBoundingClientRect().top;

    await act(() =>
      appAtomRegistry.set(
        atom,
        AsyncResult.success(view({ text: `${lines(9)}\n`, truncated: false, running: true })),
      ),
    );

    const peek = screen.container.querySelector("[data-command-output-peek]")!;
    await vi.waitFor(() => expect(peek.textContent).toBe("line 4line 5line 6line 7line 8"));
    expect(nextRow.getBoundingClientRect().top).toBe(reservedTop);
  });
});
