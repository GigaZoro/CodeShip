import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PullRequestCheckoutMenu } from "./PullRequestDetailActions";

it("labels the checkout choices with the branch and the machine they act on", async () => {
  await using _screen = await render(
    <PullRequestCheckoutMenu
      branch="feature/review-controls"
      machine="Studio Mac"
      handoff={null}
      checkoutRoot="/repo"
      canPrepareWorktree
      canCheckoutHere
      onCheckout={() => {}}
      pickableEnvironments={[]}
      actingEnvironmentId={EnvironmentId.make("environment")}
      onActingEnvironmentChange={() => {}}
      term="pr"
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Check out" }));

  const choices = page.getByRole("group", { name: "feature/review-controls Studio Mac" });
  await expect
    .element(choices.getByRole("menuitem", { name: /In a separate worktree/ }))
    .toBeVisible();
  await expect.element(choices.getByRole("menuitem", { name: /In this repository/ })).toBeVisible();
});
