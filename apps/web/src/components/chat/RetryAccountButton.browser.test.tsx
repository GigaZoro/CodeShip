import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { RetryAccountButton } from "./RetryAccountButton";

const formatTime = (isoDate: string) => `at ${isoDate}`;

it("titles the toast API credit available only when the server confirmed an API credit check", async () => {
  using toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("retry-toast");

  {
    await using screen = await render(
      <RetryAccountButton
        apiCredit
        accountName="Claude"
        formatTime={formatTime}
        onRetry={async () => ({})}
      />,
    );
    await screen.getByRole("button", { name: "Check API credit: Claude" }).click();
    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "success", title: "Account released" });
  }

  {
    await using screen = await render(
      <RetryAccountButton
        apiCredit
        accountName="Claude"
        formatTime={formatTime}
        onRetry={async () => ({ apiCreditChecked: true })}
      />,
    );
    await screen.getByRole("button", { name: "Check API credit: Claude" }).click();
    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "success", title: "API credit available" });
  }

  {
    await using screen = await render(
      <RetryAccountButton
        apiCredit
        accountName="Claude"
        formatTime={formatTime}
        onRetry={async () => ({ limitedUntil: "2026-12-12T14:00:00.000Z" })}
      />,
    );
    await screen.getByRole("button", { name: "Check API credit: Claude" }).click();
    await expect
      .poll(() => toastAdd.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "warning", title: "Account still limited" });
  }
});
