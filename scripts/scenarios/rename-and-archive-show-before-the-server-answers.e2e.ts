/// <reference lib="dom" />
import { expect } from "e2e";

import { installCommandGate, renameOpenThread } from "./app-steps.ts";
import { test, WEB } from "./t3.ts";

test(
  "Renaming and archiving a chat show before the server answers",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Old name", messages: ["Start"] });
    const commands = await installCommandGate(browser);

    await t3.open(thread);
    const actions = (title: string) => screen.getByRole("button", `Thread actions for ${title}`);
    const unarchive = screen.getByRole("button", "Unarchive", { exact: true });

    await actions("Old name").waitFor();
    await commands.hold();
    await renameOpenThread(screen, "Old name", "New name");
    await expect(actions("New name")).toBeVisible();
    await app.screenshot("renamed-before-the-answer");
    await commands.release();

    await commands.hold();
    await actions("New name").tap();
    await screen.getByRole("menuitem", "Archive thread").tap();
    await expect(unarchive).toBeVisible();
    await app.screenshot("archived-before-the-answer");
    // Archiving again while the chat is still open must not cost the first one its Undo.
    await browser.keyboard.press("ControlOrMeta+Alt+e");
    await commands.release();

    // Once the server has archived the chat, the app offers the Undo and leaves for a new draft.
    await expect(screen.getByRole("button", /to undo$/)).toBeVisible();
    await expect(unarchive).toBeHidden();
    await app.screenshot("left-with-an-undo");
    await t3.open(thread);
    await expect(actions("New name")).toBeVisible();
    await expect(unarchive).toBeVisible();
    await app.screenshot("both-kept-after-a-reload");
  },
);
