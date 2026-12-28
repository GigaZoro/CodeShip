import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { forgetLoadedModules, loadedModules } from "../../test/coldModules";
import { render } from "../../test/render";
import { ReleaseNotesButton, ReleaseNotesDialog } from "./ReleaseNotesButton";

// In its own file: the button's other test imports the notes, which would load them here too.
it("loads the shipped history when the dialog opens, not with the app", async () => {
  await using screen = await render(
    <>
      <ReleaseNotesDialog />
      <ReleaseNotesButton />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "Release notes", exact: true });
  await expect.element(trigger).toBeVisible();

  // The page requests a module once, so notes that came with the app would be missing below.
  forgetLoadedModules();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Release notes", exact: true });
  await expect.element(dialog.getByRole("article").first()).toBeVisible();
  expect(loadedModules().filter((path) => path.includes("virtual:release-notes"))).toHaveLength(1);
});
