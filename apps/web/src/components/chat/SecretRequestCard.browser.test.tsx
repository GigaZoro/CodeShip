import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SecretRequestCard } from "./SecretRequestCard";

const answer = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: () => answer }) as never);
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => false,
}));

it("sends a card whose optional field was left empty", async () => {
  answer.mockResolvedValue(AsyncResult.success({}));
  const screen = await render(
    <SecretRequestCard
      environmentId={EnvironmentId.make("local")}
      visibility="local"
      item={
        {
          id: "item-1",
          threadId: "thread-1",
          type: "secret_request",
          secretStatus: "pending",
          label: "Partner portal sign-in",
          reason: "To download last month's payout report.",
          host: "portal.acme.dev",
          account: "a@acme.dev",
          fields: [
            { name: "email", label: "Email", secret: false },
            { name: "password", label: "Password" },
            { name: "code", label: "Two-factor code", optional: true },
          ],
        } as never
      }
    />,
  );
  const save = page.getByRole("button", { name: "Save securely" });
  await expect.element(page.getByText("portal.acme.dev · a@acme.dev")).toBeVisible();

  await page.getByLabelText("Two-factor code (optional)", { exact: true }).fill("123456");
  await page.getByLabelText("Email", { exact: true }).fill("a@acme.dev");
  await expect.element(save).toBeDisabled();

  await page.getByLabelText("Two-factor code (optional)", { exact: true }).clear();
  await page.getByLabelText("Password", { exact: true }).fill("pw");
  await expect.element(save).toBeEnabled();
  await save.click();
  expect(answer).toHaveBeenCalledExactlyOnceWith({
    environmentId: "local",
    input: {
      threadId: "thread-1",
      turnItemId: "item-1",
      answer: { type: "save", values: { email: "a@acme.dev", password: "pw" } },
    },
  });
  await screen.unmount();
});
