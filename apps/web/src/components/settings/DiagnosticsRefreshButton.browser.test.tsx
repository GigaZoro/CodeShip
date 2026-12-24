import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DiagnosticsRefreshButton } from "./DiagnosticsRefreshButton";

it("keeps focus and ignores presses while a refresh runs", async () => {
  const onClick = vi.fn();
  const button = (isPending: boolean) => (
    <DiagnosticsRefreshButton isPending={isPending} label="Refresh processes" onClick={onClick} />
  );
  await using screen = await render(button(false));
  const refresh = screen.getByRole("button", { name: "Refresh processes" });
  (refresh.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(onClick).toHaveBeenCalledTimes(1);

  await screen.rerender(button(true));
  await expect.element(refresh).toHaveAttribute("aria-disabled", "true");
  await expect.element(refresh).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onClick).toHaveBeenCalledTimes(1);
});
