import { RuntimeRequestId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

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
