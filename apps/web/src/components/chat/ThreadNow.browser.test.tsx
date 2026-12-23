import "~/index.css";
import { TerminalIcon } from "lucide-react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { InlineButton } from "../ui/button";
import { ThreadNow } from "./ThreadNow";
import {
  assertMidlineAligned,
  assertNoClippedControl,
  assertSingleRowHeight,
  assertTouchTargetClearance,
} from "./__tests__/layoutGeometry";

const title = "Waiting · Comment matching on a long-running background command";

function statusRow(attention: boolean, elapsed: string) {
  const item = {
    id: attention ? "run-stop:one" : "background-work:one",
    icon: <TerminalIcon data-testid="icon" />,
    title,
    announce: title,
    actions: (
      <>
        <span className="tabular-nums">{elapsed}</span>
        <InlineButton>Details</InlineButton>
        <InlineButton>Stop</InlineButton>
      </>
    ),
  };
  return (
    <div className="w-80">
      <ThreadNow work={attention ? null : item} attention={attention ? item : null} goal={null} />
    </div>
  );
}

it("keeps a clipped status on the same line as its controls without overlapping hit areas", async () => {
  await using screen = await render(statusRow(true, "26s"));
  const details = screen.getByRole("button", { name: "Details", exact: true });
  const stop = screen.getByRole("button", { name: "Stop" });
  const overflow = screen.getByRole("button", { name: /Show details/ });
  await expect.element(overflow).toBeVisible();
  await vi.waitFor(() => {
    const line = screen.container.querySelector("[data-thread-now-line]")!;
    const text = line.querySelector(".truncate")!;
    const controls = [overflow.element(), details.element(), stop.element()];
    for (const node of [
      screen.getByTestId("icon").element(),
      screen.getByText("26s").element(),
      ...controls,
    ]) {
      assertMidlineAligned(text, node);
    }
    for (const control of controls) assertNoClippedControl(line, control);
    assertTouchTargetClearance(controls);
    assertSingleRowHeight(line);
  });
});

it("announces the change of state without announcing every tick", async () => {
  await using screen = await render(
    <div className="w-80">
      <ThreadNow attention={null} work={null} goal={null} />
    </div>,
  );
  const region = screen.container.querySelector('[role="alert"]');
  expect(region?.textContent).toBe("");
  await screen.rerender(statusRow(true, "26s"));
  expect(region?.textContent).toContain(title);
  await screen.rerender(statusRow(true, "27s"));
  await expect.element(screen.getByText("27s")).toBeVisible();
  expect(region?.isConnected).toBe(true);
  expect(region?.textContent).toBe(title);
});

// An idle chat has no footer, so the footer often mounts with its first message already inside.
// Screen readers skip a status region that arrives with its text, and announce an alert.
it.each([
  { attention: true, alert: title, status: ["", ""] },
  { attention: false, alert: "", status: [title, ""] },
])("mounts with attention=$attention as an alert only", async ({ attention, alert, status }) => {
  await using screen = await render(statusRow(attention, "26s"));
  const texts = (role: string) =>
    [...screen.container.querySelectorAll(`[role="${role}"]`)].map((node) => node.textContent);
  expect(texts("alert")).toEqual([alert]);
  expect(texts("status")).toEqual(status);
});

it("keeps one way to open background details when the label is clipped", async () => {
  await using screen = await render(statusRow(false, "26s"));
  await expect.element(screen.getByRole("button", { name: "Details", exact: true })).toBeVisible();
  expect(screen.container.querySelectorAll("button")).toHaveLength(2);
});
