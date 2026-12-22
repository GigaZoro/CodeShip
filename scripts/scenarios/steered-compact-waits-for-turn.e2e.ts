import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const threadRuntimeSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = (yield* Path.Path).join(T3_HOME, "userdata/settings.json");
  const original = yield* fs.readFileString(settingsPath);
  const settings = yield* decodeSettings(original);
  return {
    supervise: fs.writeFileString(
      settingsPath,
      yield* encodeSettings({ ...settings, defaultRuntimeMode: "approval-required" }),
    ),
    restore: fs.writeFileString(settingsPath, original),
  };
});

/**
 * Queues `/compact` the way a person's own browser does. The CLI sends as an agent, whose queued
 * messages offer no Send now, and a composer send on the waiting thread declines its approval.
 */
const queueCompactAsPerson = Effect.fn("scenario.queueCompactAsPerson")(function* (
  origin: string,
  threadId: string,
) {
  const client = yield* rpcClient(T3_HOME, origin);
  const commandId = CommandId.make(`queue-compact-${threadId}`);
  yield* client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId,
    threadId: ThreadId.make(threadId),
    messageId: MessageId.make(commandId),
    text: "/compact",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  });
}, Effect.scoped);

test(
  "/compact sent while the agent works waits for the turn",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    // The showcase recording streams for several seconds, long enough to send into its turn.
    const thread = await t3.thread({
      project,
      title: "Long work",
      messages: ["Show me around"],
      model: "showcase",
    });
    await t3.open(thread);

    const composer = screen.getByRole("textbox");
    await composer.tap();
    await composer.pressSequentially("Show me again");
    await composer.press("Enter");
    await expect(screen.getByRole("button", "Stop agent")).toBeVisible();

    // The trailing space closes the slash menu so Enter sends instead of picking a command.
    await composer.pressSequentially("/compact ");
    await composer.press("Enter");
    await app.screenshot("compact-sent");
    await expect(screen.getByRole("button", "Edit queued message")).toBeVisible();

    const settings = await runPromise(threadRuntimeSettings);
    try {
      // An approval holds this turn open, so the queued command stays put while Send now is hovered.
      await runPromise(settings.supervise);
      const waiting = await t3.thread({
        project,
        title: "Waiting work",
        messages: ["Change the file"],
        model: "approval",
      });
      await runPromise(queueCompactAsPerson(app.baseUrl ?? "", waiting.threadId));
      await t3.open(waiting);
      await screen.getByRole("button", "Approve").waitFor();
      const sendNow = screen.getByRole("button", "Send now");
      await sendNow.waitFor();
      // Wait for LegendList's initial item measurement before placing the pointer on the footer row.
      await browser.evaluate(
        () =>
          new Promise<null>((resolve) => {
            let previousTop: number | null = null;
            let stableFrames = 0;
            const check = () => {
              const button = [...document.querySelectorAll("button")].find((candidate) =>
                candidate.textContent?.includes("Send now"),
              );
              const top = button ? Math.round(button.getBoundingClientRect().top) : null;
              if (top !== null && top === previousTop) {
                stableFrames += 1;
                if (stableFrames >= 3) {
                  resolve(null);
                  return;
                }
              } else {
                previousTop = top;
                stableFrames = 0;
              }
              requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          }),
      );
      await sendNow.hover();
      await expect(
        screen.getByText("Move this command to the front of the queue", { exact: false }),
      ).toBeVisible();
      await app.screenshot("send-now-tooltip");
    } finally {
      await runPromise(settings.restore);
    }
  },
);
