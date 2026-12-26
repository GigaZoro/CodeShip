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
  expect(
    interceptPageDialogs(page.contents, { opened: (dialog) => opened.push(dialog), closed }),
  ).toBe(true);
  const ask = () => {
    const info = { messageText: "Leave?" };
    const answer = vi.fn();
    page.events.emit("-run-dialog", info, answer);
    return { info, answer, dialog: opened.at(-1)! };
  };
  return { ...page, ask, closed };
};

describe("interceptPageDialogs", () => {
  it("opens no box until it is asked to, then Electron's own once", () => {
    const { contents, showBox, ask } = interceptedPage();
    const { info, answer, dialog } = ask();
    expect(showBox).not.toHaveBeenCalled();

    dialog.show();
    dialog.show();
    dialog.dismiss();
    expect(showBox.mock.calls).toEqual([[info, answer]]);
    expect(showBox.mock.contexts).toEqual([contents]);
    expect(answer).not.toHaveBeenCalled();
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
    const handlers = { opened: vi.fn(), closed: vi.fn() };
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
