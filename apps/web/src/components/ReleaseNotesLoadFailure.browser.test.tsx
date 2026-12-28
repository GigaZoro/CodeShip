import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import "../index.css";
import { ReleaseNotesButton, ReleaseNotesDialog } from "./ReleaseNotesButton";

vi.mock("./ReleaseNotesHistory", () => {
  throw new Error("The server went away.");
});

it("keeps the app when the release notes cannot be loaded, and offers a reload", async () => {
  await using screen = await render(
    <>
      <ReleaseNotesDialog />
      <ReleaseNotesButton />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "Release notes", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Release notes", exact: true });
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("Could not load the release notes.");
  await expect.element(dialog.getByRole("button", { name: "Reload app" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trigger).toBeVisible();
});
