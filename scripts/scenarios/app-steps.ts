/// <reference lib="dom" />
// Steps several scenarios take through the app, so a changed control is repaired once.
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@t3tools/shared/socketFrameParts";
import type { Browser } from "@e2e-dev/web";
import { expect, type Screen } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, uuid, type T3 } from "./t3.ts";

/**
 * Sends a message the way a person's own browser does. The CLI sends as an agent, whose queued
 * messages offer no Send now and whose message after a failed turn counts as an automatic retry.
 */
export const sendAsPerson = Effect.fn("scenario.sendAsPerson")(function* (
  origin: string,
  input: {
    readonly threadId: string;
    readonly text: string;
    /** `queue_after_active` waits behind the running turn. */
    readonly mode: "start_immediately" | "queue_after_active";
  },
) {
  const client = yield* rpcClient(T3_HOME, origin);
  const id = yield* uuid;
  yield* client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId: ThreadId.make(input.threadId),
    messageId: MessageId.make(id),
    text: input.text,
    attachments: [],
    dispatchMode: { type: input.mode },
    createdBy: "user",
    creationSource: "web",
  });
}, Effect.scoped);

/** Turns on a thread details item that starts hidden. Opens Settings, so call it before the thread. */
export async function showInThreadDetails(
  t3: Pick<T3, "open">,
  screen: Screen,
  item: "Git actions" | "Servers",
) {
  await t3.open("/settings/chat");
  await screen.getByRole("button", /^Thread details: \d+ of \d+ on$/).tap();
  const choice = screen.getByRole("menuitemcheckbox", item);
  await choice.tap();
  await expect(choice).toHaveAttribute("aria-checked", "true");
}

/** Opens the thread details panel, which starts closed. */
export async function openThreadDetails(screen: Screen) {
  const toggle = screen.getByRole("button", "Toggle thread details panel");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.tap();
}

/** Needs `showInThreadDetails(t3, screen, "Git actions")` first. */
export async function openCommitDialog(screen: Screen) {
  await openThreadDetails(screen);
  const workspace = screen.getByRole("button", /^Workspace and Git controls/);
  await workspace.waitFor();
  if ((await workspace.getAttribute("aria-expanded")) !== "true") await workspace.tap();
  await screen.getByRole("button", "Git action options").tap();
  await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
}

/** Submits Settings > Connections > Add environment. */
export async function submitMachine(
  screen: Screen,
  { host, token }: { readonly host: string; readonly token: string },
) {
  await screen.getByRole("button", "Add environment").tap();
  const dialog = screen.getByRole("dialog");
  await dialog.getByPlaceholder("backend.example.com").fill(host);
  await dialog.getByPlaceholder("PAIRCODE").fill(token);
  await dialog.getByRole("button", "Add environment").tap();
}

/** The actions menu of the added machine. The connections open as a map; only the list has it. */
export async function openMachineList(screen: Screen) {
  await screen.getByRole("button", "List", { exact: true }).tap();
  return screen.getByRole("button", "More actions for Scenario");
}

/** Adds a machine from Settings > Connections and waits until it is connected. */
export async function addMachine(
  screen: Screen,
  machine: { readonly host: string; readonly token: string },
) {
  await submitMachine(screen, machine);
  const actions = await openMachineList(screen);
  await actions.waitFor({ timeout: 60_000 });
  return actions;
}

/**
 * Makes the server send each RPC frame whole, for a scenario that reads incoming frames: the app
 * asks for large ones in parts, which are not JSON on their own. Call it before the scenario's own
 * init script wraps the socket.
 */
export const receiveWholeSocketFrames = (browser: Browser) =>
  browser.addInitScript((framePartsParam) => {
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const whole = new URL(url, window.location.href);
        whole.searchParams.delete(framePartsParam);
        super(whole, protocols);
      }
    };
  }, SOCKET_FRAME_PARTS_QUERY_PARAM);

declare global {
  interface Window {
    commandGate?: { readonly hold: () => void; readonly release: () => void };
  }
}

/** A server too busy to answer: between `hold` and `release`, commands wait in the browser. */
export async function installCommandGate(browser: Browser) {
  await browser.addInitScript(() => {
    type Frame = { readonly _tag?: string; readonly tag?: string };
    let held: Array<() => void> | undefined;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (this: WebSocket, data) {
      if (held === undefined || typeof data !== "string") return send.call(this, data);
      const frames: Frame[] = [JSON.parse(data)].flat();
      const isCommand = (frame: Frame) =>
        frame._tag === "Request" && frame.tag === "orchestration.dispatchCommand";
      const commands = frames.filter(isCommand);
      if (commands.length === 0) return send.call(this, data);
      const others = frames.filter((frame) => !isCommand(frame));
      if (others.length > 0) send.call(this, JSON.stringify(others));
      held.push(() => send.call(this, JSON.stringify(commands)));
    };
    window.commandGate = {
      hold: () => {
        held = [];
      },
      release: () => {
        const waiting = held ?? [];
        held = undefined;
        for (const sendNow of waiting) sendNow();
      },
    };
  });
  return {
    hold: () => browser.evaluate(() => (window.commandGate!.hold(), null)),
    release: () => browser.evaluate(() => (window.commandGate!.release(), null)),
  };
}

/** Renames the open chat in its header, which an archived chat allows too. */
export async function renameOpenThread(screen: Screen, from: string, to: string) {
  await screen.getByRole("button", `Thread actions for ${from}`).doubleTap();
  const title = screen.getByRole("textbox", "Thread title");
  await title.fill(to);
  await title.press("Enter");
}
