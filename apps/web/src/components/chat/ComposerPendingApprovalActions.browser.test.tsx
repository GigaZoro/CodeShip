import { RuntimeRequestId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { controlsLosingClicks, hasMinimumTarget } from "../../../test/hitArea";
import { render } from "../../../test/render";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";

it.each(["inline", "composer"] as const)(
  "closes a pending %s decision menu when its request changes in place",
  async (presentation) => {
    const answer = vi.fn(async () => {});
    const actions = (id: string) => (
      <ComposerPendingApprovalActions
        presentation={presentation}
        requestId={RuntimeRequestId.make(id)}
        isResponding={false}
        canRespond
        onRespondToApproval={answer}
      />
    );
    await using screen = await render(actions("first"));
    const more = screen.getByRole("button", { name: "More approval options" });
    const firstApprove = screen.getByRole("button", { name: "Approve", exact: true }).element();
    await more.click();
    const persistent = page.getByRole("menuitem", { name: "Always allow this session" });
    await expect.element(persistent).toBeVisible();
    await screen.rerender(actions("replacement"));
    expect(firstApprove.isConnected).toBe(false);
    expect(persistent.query()).toBeNull();
    expect(answer).not.toHaveBeenCalled();
    await more.click();
    await persistent.click();
    expect(answer).toHaveBeenCalledExactlyOnceWith("replacement", "acceptForSession");
  },
);

it("gives inline decisions a target of at least 24 px", async () => {
  await using screen = await render(
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-6 text-xs">
      <ComposerPendingApprovalActions
        presentation="inline"
        requestId={RuntimeRequestId.make("target")}
        isResponding={false}
        canRespond
        onRespondToApproval={async () => {}}
      />
    </div>,
  );
  const approve = screen.getByRole("button", { name: "Approve", exact: true });
  await expect.element(approve).toBeVisible();
  const buttons = [...screen.container.querySelectorAll("button")];
  expect(buttons.filter((button) => !hasMinimumTarget(button)).map((b) => b.textContent)).toEqual(
    [],
  );
  expect(controlsLosingClicks(screen.container)).toEqual([]);
});
