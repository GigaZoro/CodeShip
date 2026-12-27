import * as NodeEvents from "node:events";
import { describe, expect, it, vi } from "vite-plus/test";

import type { PageDialog } from "./DesktopBrowserHost.ts";
import { interceptPageDialogs } from "./PageDialogs.ts";

const makePage = () => {
  const showBox = vi.fn();
  const state = { destroyed: false };
  const events = Object.assign(new NodeEvents.EventEmitter(), {
    isDestroyed: () => state.destroyed,
  });
  events.on("-run-dialog", showBox);
  return { contents: events as unknown as Electron.WebContents, events, showBox, state };
};

const interceptedPage = () => {
  const page = makePage();
  const opened: PageDialog[] = [];
  const closed = vi.fn();
  /** What the page and the host heard, in order. */
  const heard: unknown[] = [];
  const answered = (byPerson: boolean) =>
    void heard.push(byPerson ? "person answers" : "Electron answers");
  expect(
    interceptPageDialogs(page.contents, {
      opened: (dialog) => opened.push(dialog),
      answered,
      closed,
    }),
  ).toBe(true);
  const ask = () => {
    const info = { messageText: "Leave?" };
    const answer = vi.fn((...given: unknown[]) => void heard.push(given));
    page.events.emit("-run-dialog", info, answer);
    return { info, answer, dialog: opened.at(-1)! };
  };
  /** A click in the box Electron opened last. */
  const click = (accept: boolean) =>
    (page.showBox.mock.lastCall![1] as (accept: boolean, text: string) => void)(accept, "");
  return { ...page, ask, closed, heard, click };
};

describe("interceptPageDialogs", () => {
  it("opens no box until it is asked to, then Electron's own once", () => {
    const { contents, showBox, heard, ask, click } = interceptedPage();
    const { info, answer, dialog } = ask();
    expect(showBox).not.toHaveBeenCalled();

    dialog.show();
    dialog.show();
    dialog.dismiss();
    expect(showBox.mock.calls).toEqual([[info, expect.any(Function)]]);
    expect(showBox.mock.contexts).toEqual([contents]);
    expect(answer).not.toHaveBeenCalled();

    // The page goes on from the answer, so whose it is must be known before.
    click(true);
    click(false);
    expect(heard).toEqual(["person answers", [true, ""]]);
  });

  it("does not take an answer Electron gives without a box for the person's", () => {
    const { showBox, heard, ask } = interceptedPage();
    showBox.mockImplementation((_info, answer: (accept: boolean, text: string) => void) =>
      answer(false, ""),
    );
    ask().dialog.show();
    expect(heard).toEqual(["Electron answers", [false, ""]]);
  });

  it("closes the box of a dialog that was answered elsewhere, and no other", () => {
    const { events, closed, heard, ask, click } = interceptedPage();
    const boxClosed = vi.fn();
    events.on("-cancel-dialogs", boxClosed);
    const held = ask();
    held.dialog.withdraw();
    expect(boxClosed).not.toHaveBeenCalled();

    const shown = ask();
    shown.dialog.show();
    held.dialog.withdraw();
    expect(boxClosed).not.toHaveBeenCalled();
    shown.dialog.withdraw();
    shown.dialog.withdraw();
    expect(boxClosed).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);

    // A click that was already on its way answers nothing, not even the page's next dialog.
    ask();
    click(true);
    expect(heard).toEqual([]);
  });

  it("answers a dismissed dialog with Cancel, once", () => {
    const { showBox, ask } = interceptedPage();
    const { answer, dialog } = ask();
    dialog.dismiss();
    dialog.dismiss();
    dialog.show();
    expect(answer.mock.calls).toEqual([[false, ""]]);
    expect(showBox).not.toHaveBeenCalled();
  });

  it("leaves a dialog alone once its page has closed it, moved on or gone", () => {
    const { events, state, showBox, closed, ask } = interceptedPage();
    const cancelled = ask();
    events.emit("-cancel-dialogs");
    expect(closed).toHaveBeenCalledTimes(1);
    const replaced = ask();
    const last = ask();
    state.destroyed = true;
    for (const { dialog, answer } of [cancelled, replaced, last]) {
      dialog.show();
      dialog.dismiss();
      expect(answer).not.toHaveBeenCalled();
    }
    expect(showBox).not.toHaveBeenCalled();
  });

  it("changes nothing when Electron asks dialogs in another way", () => {
    const handlers = { opened: vi.fn(), answered: vi.fn(), closed: vi.fn() };
    const none = new NodeEvents.EventEmitter();
    expect(interceptPageDialogs(none as unknown as Electron.WebContents, handlers)).toBe(false);
    expect(none.eventNames()).toEqual([]);

    const { contents, events, showBox } = makePage();
    const other = vi.fn();
    events.on("-run-dialog", other);
    expect(interceptPageDialogs(contents, handlers)).toBe(false);
    events.emit("-run-dialog", {}, vi.fn());
    expect(showBox).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    expect(handlers.opened).not.toHaveBeenCalled();
  });
});
