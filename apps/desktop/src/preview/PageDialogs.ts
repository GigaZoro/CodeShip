import type { PageDialog } from "./DesktopBrowserHost.ts";

/** Internal Electron events, neither typed nor documented. */
const RUN_DIALOG = "-run-dialog";
const CANCEL_DIALOGS = "-cancel-dialogs";

/**
 * Electron asks a page's alert() and confirm() in a modal box of its own, over whatever the
 * person is doing, and has no setting to decide that per dialog. This takes the place of the
 * one listener that opens the box and hands each dialog on instead. False when Electron no
 * longer has that listener, and then nothing changes.
 */
export const interceptPageDialogs = (
  contents: Electron.WebContents,
  { opened, closed }: { opened: (dialog: PageDialog) => void; closed: () => void },
): boolean => {
  const events: NodeJS.EventEmitter = contents;
  const [showBox, ...others] = events.listeners(RUN_DIALOG);
  if (showBox === undefined || others.length > 0) return false;
  let open: object | null = null;
  events.removeAllListeners(RUN_DIALOG);
  events.on(RUN_DIALOG, (info: unknown, answer: (accept: boolean, text: string) => void) => {
    const dialog = {};
    open = dialog;
    // Chromium drops the answer callback with the page; calling it later can crash the app.
    const settle = (how: () => void) => {
      if (open !== dialog || contents.isDestroyed()) return;
      open = null;
      how();
    };
    opened({
      show: () => settle(() => showBox.call(contents, info, answer)),
      dismiss: () => settle(() => answer(false, "")),
    });
  });
  events.on(CANCEL_DIALOGS, () => {
    open = null;
    closed();
  });
  return true;
};
