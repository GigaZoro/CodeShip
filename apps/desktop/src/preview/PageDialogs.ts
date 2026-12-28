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
  {
    opened,
    answered,
    closed,
  }: {
    opened: (dialog: PageDialog) => void;
    /**
     * One is answered here, and the page goes on right after. Electron itself answers one it
     * opens no box for, prompt() among them, instead of the person.
     */
    answered: (byPerson: boolean) => void;
    /** The page dropped its dialog, or left without one. */
    closed: () => void;
  },
): boolean => {
  const events: NodeJS.EventEmitter = contents;
  const [showBox, ...others] = events.listeners(RUN_DIALOG);
  if (showBox === undefined || others.length > 0) return false;
  let open: { boxed: boolean } | null = null;
  events.removeAllListeners(RUN_DIALOG);
  events.on(RUN_DIALOG, (info: unknown, answer: (accept: boolean, text: string) => void) => {
    const dialog = { boxed: false };
    open = dialog;
    // Chromium drops the answer callback with the page; calling it later can crash the app.
    const waits = () => open === dialog && !contents.isDestroyed();
    opened({
      show: () => {
        if (!waits() || dialog.boxed) return;
        dialog.boxed = true;
        let opening = true;
        showBox.call(contents, info, (accept: boolean, text: string) => {
          if (!waits()) return;
          open = null;
          answered(!opening);
          answer(accept, text);
        });
        opening = false;
      },
      dismiss: () => {
        if (!waits() || dialog.boxed) return;
        open = null;
        answer(false, "");
      },
      withdraw: () => {
        if (open !== dialog) return;
        open = null;
        // Electron closes its box on this, but does not hear of an answer given elsewhere.
        if (dialog.boxed) events.emit(CANCEL_DIALOGS);
      },
    });
  });
  events.on(CANCEL_DIALOGS, () => {
    open = null;
    closed();
  });
  return true;
};
