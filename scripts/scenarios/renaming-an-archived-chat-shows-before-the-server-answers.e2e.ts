/// <reference lib="dom" />
import { expect } from "e2e";

import { installCommandGate, renameOpenThread } from "./app-steps.ts";
import { test, WEB } from "./t3.ts";

test(
  "Renaming an archived chat shows before the server answers",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Old name", messages: ["Start"] });
    const commands = await installCommandGate(browser);

    await t3.open(thread);
    const actions = (title: string) => screen.getByRole("button", `Thread actions for ${title}`);
    const unarchive = screen.getByRole("button", "Unarchive", { exact: true });
    await actions("Old name").tap();
    await screen.getByRole("menuitem", "Archive thread").tap();
    await expect(screen.getByRole("button", /to undo$/)).toBeVisible();

    // An archived chat has no row in the thread list, so its header reads the chat itself.
    await t3.open(thread);
    await unarchive.waitFor();
    await commands.hold();
    await renameOpenThread(screen, "Old name", "New name");
    await expect(actions("New name")).toBeVisible();
    await app.screenshot("renamed-before-the-answer");
    await commands.release();

    await t3.open(thread);
    await expect(actions("New name")).toBeVisible();
    await expect(unarchive).toBeVisible();
    await app.screenshot("kept-after-a-reload");
  },
);
