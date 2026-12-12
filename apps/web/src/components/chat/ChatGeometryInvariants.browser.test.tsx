import "~/index.css";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { TerminalIcon } from "lucide-react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";
import { emulateMediaFeatures } from "../../../test/emulatedMedia";
import { render } from "../../../test/render";
import { InlineButton } from "../ui/button";
import { ChildThreadApprovals } from "./ChildThreadApprovals";
import { ComposerBanner } from "./ComposerBanner";
import { ThreadErrorBanner } from "./ThreadErrorBanner";
import { ThreadFindBar } from "./ThreadFindBar";
import { ThreadNow } from "./ThreadNow";
import { ThreadStatusLine } from "./ThreadStatusLine";
import { WorkLogRow } from "./WorkLog";
import {
  assertMidlineAligned,
  assertNoClippedControl,
  assertSingleRowHeight,
  assertTouchTargetClearance,
} from "./__tests__/layoutGeometry";

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/threads", () => ({ threadEnvironment: { respondToApproval: {} } }));

const command = "echo مرحبا \u202e" + "результати/".repeat(20);
const approvals = ["один", "два", "три"].map((title) => ({
  title,
  thread: { environmentId: EnvironmentId.make(title), threadId: ThreadId.make("worker") },
  lineage: {
    parentThreadId: ThreadId.make("parent"),
    relationshipToParent: "subagent" as const,
    rootThreadId: ThreadId.make("parent"),
  },
  approval: {
    requestId: RuntimeRequestId.make("request"),
    requestKind: "command" as const,
    responseCapability: "live" as const,
    detail: command,
    createdAt: "2026-11-01T00:00:00.000Z",
  },
}));
const noop = () => {};

function ChatStack({ width, rtl, elapsed }: { width: number; rtl: boolean; elapsed: number }) {
  return (
    <div
      data-chat-canvas=""
      data-status-colors="calm"
      dir={rtl ? "rtl" : "ltr"}
      style={{ width, zoom: width === 768 ? 1.25 : 1 }}
      className="flex flex-col"
    >
      <ThreadErrorBanner error="З’єднання з віддаленим середовищем перервано" onDismiss={noop} />
      <div className="flex min-w-0 flex-col">
        <ThreadFindBar
          open
          query="робота"
          matchCount={12}
          activeIndex={1}
          navigationId={1}
          focusRequestId={1}
          settled
          status={null}
          onNext={noop}
          onPrevious={noop}
          onClose={noop}
          onRetry={noop}
          onQueryChange={noop}
        />
        <WorkLogRow icon={<TerminalIcon />} label={command} trailing={<span>{elapsed}s</span>} />
      </div>
      <ThreadNow
        attention={{
          id: "child-input",
          title: "Потрібне підтвердження дії в іншому середовищі ".repeat(4),
          icon: <ComposerBanner.Dot data-testid="indicator" />,
          actions: <InlineButton>Відкрити запит</InlineButton>,
        }}
        work={{
          id: "background-work",
          icon: <TerminalIcon />,
          title: "Очікування · " + command,
          meta: <span>{elapsed}s</span>,
          actions: (
            <>
              <InlineButton>Докладніше</InlineButton>
              <InlineButton>Зупинити</InlineButton>
            </>
          ),
        }}
        goal={null}
      />
      <ThreadStatusLine
        icon={<TerminalIcon />}
        label="Відкладено на 30 хвилин"
        actionLabel="Повернути"
        onAction={noop}
      />
      {/* A block parent, as in ChatView: directly in this flex column the card would be 0px wide. */}
      <div>
        <ChildThreadApprovals approvals={approvals} />
      </div>
    </div>
  );
}

it.each([320, 375, 768, 1440])(
  "preserves the chat controls across streaming updates at %ipx",
  async (width) => {
    const rtl = width === 320 || width === 768;
    const coarse = width < 640;
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 1000);
    await using _reset = {
      async [Symbol.asyncDispose]() {
        await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
        await page.viewport(previous.width, previous.height);
      },
    };
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: coarse });
    await using _media = await emulateMediaFeatures([{ name: "forced-colors", value: "active" }]);
    await using screen = await render(<ChatStack width={width} rtl={rtl} elapsed={9} />);
    await screen.rerender(<ChatStack width={width} rtl={rtl} elapsed={10} />);
    expect(matchMedia("(pointer: coarse)").matches).toBe(coarse);
    expect(matchMedia("(forced-colors: active)").matches).toBe(true);
    const dot = screen.getByTestId("indicator").element();
    const canvas = screen.container.querySelector("[data-chat-canvas]")!;
    const find = screen.getByRole("search").element();
    const error = screen.getByRole("button", { name: "Dismiss error" }).element();
    await vi.waitFor(() => {
      expect(getComputedStyle(dot).backgroundColor).not.toBe(getComputedStyle(dot).outlineColor);
      expect(find.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        error.getBoundingClientRect().bottom,
      );
      expect(canvas.scrollWidth).toBeLessThanOrEqual(canvas.clientWidth + 1);
      expect(screen.container.querySelectorAll("[data-approval-detail]")).toHaveLength(1);
      const lines = canvas.querySelectorAll(
        "[data-thread-now-line], [data-chat-thread-status-line]",
      );
      expect(lines).toHaveLength(3);
      const targets: Element[] = [];
      for (const line of lines) {
        const icon = line.firstElementChild!;
        const label = line.querySelector(".truncate")!;
        assertSingleRowHeight(line);
        assertMidlineAligned(icon, label);
        for (const control of line.querySelectorAll("button")) {
          assertMidlineAligned(label, control);
          assertNoClippedControl(line, control);
          expect(icon.getBoundingClientRect().left > control.getBoundingClientRect().left).toBe(
            rtl,
          );
          targets.push(control);
        }
      }
      assertTouchTargetClearance(targets);
      for (const control of canvas.querySelectorAll(
        "[data-slot=composer-banner] button, [data-thread-find-bar] button",
      )) {
        assertNoClippedControl(canvas, control);
      }
    });
  },
);
