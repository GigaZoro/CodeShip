import { type ComponentProps, createRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { requestConfirmDialog, resetConfirmDialogForTests } from "~/confirmDialog";
import { act, render } from "../../../test/render";
// The exit transitions keep a closing popup mounted while the next one takes focus.
import "~/index.css";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { AlertDialog, AlertDialogPopup, AlertDialogTitle } from "./alert-dialog";
import { Button } from "./button";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";
import { Sheet, SheetPopup, SheetTitle } from "./sheet";

function OpenedByState({
  label,
  root: Root,
  popup: Popup,
  title: Title,
  onSave,
}: {
  label: string;
  root: (
    props: Pick<ComponentProps<typeof Dialog>, "open" | "onOpenChange" | "children">,
  ) => React.ReactNode;
  popup: (props: { children: React.ReactNode }) => React.ReactNode;
  title: (props: { children: React.ReactNode }) => React.ReactNode;
  onSave?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>{label}</Button>
      {open ? (
        <Root open onOpenChange={setOpen}>
          <Popup>
            <Title>Name it</Title>
            <input autoFocus aria-label="Name" />
            <Button
              onClick={() => {
                setOpen(false);
                onSave?.();
              }}
            >
              Save
            </Button>
          </Popup>
        </Root>
      ) : null}
    </>
  );
}

const popupKinds = [
  { kind: "dialog", root: Dialog, popup: DialogPopup, title: DialogTitle },
  { kind: "alert", root: AlertDialog, popup: AlertDialogPopup, title: AlertDialogTitle },
  { kind: "sheet", root: Sheet, popup: SheetPopup, title: SheetTitle },
];

describe("dialog return focus", () => {
  it.each(popupKinds)(
    "returns to the button that opened a $kind whose field takes focus",
    async (parts) => {
      await using _screen = await render(
        <>
          <OpenedByState {...parts} label="First" />
          <OpenedByState {...parts} label="Second" />
        </>,
      );
      for (const name of ["First", "Second"]) {
        const opener = page.getByRole("button", { name });
        await act(() => opener.element().focus());
        await userEvent.keyboard("{Enter}");
        await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveFocus();
        await userEvent.keyboard("{Escape}");
        await expect.element(opener).toHaveFocus();
      }
    },
  );

  it.each(popupKinds)(
    "leaves focus in the dialog that a closing $kind opened",
    async ({ root: Root, popup: Popup, title: Title }) => {
      function Handoff() {
        const [open, setOpen] = useState<"menu" | "search" | null>(null);
        return (
          <>
            <Button onClick={() => setOpen("menu")}>Menu</Button>
            <Root open={open === "menu"} onOpenChange={() => setOpen(null)}>
              <Popup>
                <Title>Menu</Title>
                <Button onClick={() => setOpen("search")}>New thread</Button>
              </Popup>
            </Root>
            <Dialog open={open === "search"} onOpenChange={() => setOpen(null)}>
              <DialogPopup>
                <DialogTitle>Search</DialogTitle>
                <input autoFocus aria-label="Search commands" />
              </DialogPopup>
            </Dialog>
          </>
        );
      }
      await using _screen = await render(<Handoff />);
      await act(() => page.getByRole("button", { name: "Menu" }).element().focus());
      await userEvent.keyboard("{Enter}");
      const newThread = page.getByRole("button", { name: "New thread" });
      await expect.element(newThread).toBeVisible();
      await act(() => newThread.element().focus());
      await userEvent.keyboard("{Enter}");
      await expect.element(newThread).not.toBeInTheDocument();
      await expect.element(page.getByRole("textbox", { name: "Search commands" })).toHaveFocus();
    },
  );

  it.each(popupKinds)(
    "returns to the opener when a $kind closes from a popover inside it",
    async ({ root: Root, popup: Popup, title: Title }) => {
      function WithPopover() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <Button onClick={() => setOpen(true)}>Open</Button>
            <Root open={open} onOpenChange={setOpen}>
              <Popup>
                <Title>Options</Title>
                <Popover>
                  <PopoverTrigger>More</PopoverTrigger>
                  <PopoverPopup>
                    <Button onClick={() => setOpen(false)}>Done</Button>
                  </PopoverPopup>
                </Popover>
              </Popup>
            </Root>
          </>
        );
      }
      await using _screen = await render(<WithPopover />);
      const opener = page.getByRole("button", { name: "Open" });
      await act(() => opener.element().focus());
      await userEvent.keyboard("{Enter}");
      const more = page.getByRole("button", { name: "More" });
      await expect.element(more).toBeVisible();
      await act(() => more.element().focus());
      await userEvent.keyboard("{Enter}");
      const done = page.getByRole("button", { name: "Done" });
      await expect.element(done).toBeVisible();
      await act(() => done.element().focus());
      await userEvent.keyboard("{Enter}");
      await expect.element(more).not.toBeInTheDocument();
      await expect.element(opener).toHaveFocus();
    },
  );

  it.each(["at once", "with its exit transition"])(
    "returns to the opener when a confirmation closes its dialog %s",
    async (closes) => {
      resetConfirmDialogForTests();
      function Editor() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <Button onClick={() => setOpen(true)}>Edit</Button>
            {open || closes !== "at once" ? (
              <Dialog open={open} onOpenChange={setOpen}>
                <DialogPopup>
                  <DialogTitle>Edit</DialogTitle>
                  <Button
                    onClick={async () => {
                      const discard = await requestConfirmDialog("Discard?", {
                        initialFocus: "confirm",
                      });
                      if (discard) setOpen(false);
                    }}
                  >
                    Discard
                  </Button>
                </DialogPopup>
              </Dialog>
            ) : null}
            <ConfirmDialogHost />
          </>
        );
      }
      await using _screen = await render(<Editor />);
      const opener = page.getByRole("button", { name: "Edit" });
      await act(() => opener.element().focus());
      await userEvent.keyboard("{Enter}");
      const discard = page.getByRole("button", { name: "Discard" });
      await expect.element(discard).toBeVisible();
      await act(() => discard.element().focus());
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("button", { name: "Confirm" })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await expect.element(opener).toHaveFocus();
    },
  );

  it("leaves focus where closing moved it", async () => {
    const target = createRef<HTMLInputElement>();
    await using _screen = await render(
      <>
        <input ref={target} aria-label="Message" />
        <OpenedByState
          label="Open"
          root={Dialog}
          popup={DialogPopup}
          title={DialogTitle}
          onSave={() => target.current?.focus()}
        />
      </>,
    );
    await act(() => page.getByRole("button", { name: "Open" }).element().focus());
    await userEvent.keyboard("{Enter}");
    await act(() => page.getByRole("button", { name: "Save" }).element().focus());
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });
});

describe("dialog initial focus", () => {
  it.each([
    { label: "generic", options: undefined, focused: "Cancel", confirmed: false },
    {
      label: "destructive opt-in",
      options: { variant: "destructive", initialFocus: "confirm" },
      focused: "Cancel",
      confirmed: false,
    },
    { label: "opt-in", options: { initialFocus: "confirm" }, focused: "Confirm", confirmed: true },
  ] as const)(
    "focuses $focused for a $label confirmation",
    async ({ options, focused, confirmed }) => {
      resetConfirmDialogForTests();
      await using _screen = await render(<ConfirmDialogHost />);
      let confirmation: Promise<boolean> | undefined;
      await act(() => {
        confirmation = requestConfirmDialog("Continue?", options);
      });

      await expect.element(page.getByRole("button", { name: focused, exact: true })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect(confirmation).resolves.toBe(confirmed);
    },
  );

  it("focuses the dialog action and keeps the caller's popup ref", async () => {
    const popup = createRef<HTMLDivElement>();
    await using _screen = await render(
      <Dialog>
        <DialogTrigger>Open retry</DialogTrigger>
        <DialogPopup ref={popup}>
          <DialogTitle>Import failed</DialogTitle>
          <DialogClose>Cancel</DialogClose>
          <DialogAction>Try again</DialogAction>
        </DialogPopup>
      </Dialog>,
    );
    await act(() => page.getByRole("button", { name: "Open retry" }).element().focus());
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByRole("button", { name: "Try again" })).toHaveFocus();
    expect(popup.current).toBe(page.getByRole("dialog").element());
  });

  it.each(["disabled action", "caller initialFocus"] as const)(
    "falls back to Cancel for a %s",
    async (reason) => {
      const cancel = createRef<HTMLButtonElement>();
      await using _screen = await render(
        <Dialog defaultOpen>
          <DialogPopup {...(reason === "caller initialFocus" ? { initialFocus: cancel } : {})}>
            <DialogTitle>Install update?</DialogTitle>
            <DialogClose ref={cancel} render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <DialogAction disabled={reason === "disabled action"}>Install</DialogAction>
          </DialogPopup>
        </Dialog>,
      );

      await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toHaveFocus();
    },
  );

  it("focuses the popup instead of the action when opened by touch", async () => {
    await using _screen = await render(
      <Dialog>
        <DialogTrigger>Open installer</DialogTrigger>
        <DialogPopup>
          <DialogTitle>Install relay client</DialogTitle>
          <DialogClose>Cancel</DialogClose>
          <DialogAction>Install</DialogAction>
        </DialogPopup>
      </Dialog>,
    );

    const trigger = page.getByRole("button", { name: "Open installer" }).element();
    await act(() => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }),
      );
      trigger.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
      trigger.dispatchEvent(
        new PointerEvent("click", { bubbles: true, pointerType: "touch", detail: 1 }),
      );
    });

    await expect.element(page.getByRole("dialog")).toHaveFocus();
  });
});

it("moves to the nearest control when a focused row is removed from a dialog", async () => {
  using cleanup = new DisposableStack();
  const controller = createWorkspaceFocusController(document);
  cleanup.defer(() => controller.dispose());
  function Rows() {
    const [rows, setRows] = useState(["one", "two", "three"]);
    return (
      <Dialog defaultOpen>
        <DialogPopup>
          <DialogTitle>Options</DialogTitle>
          {rows.map((row) => (
            <div key={row}>
              <Button onClick={() => setRows(rows.filter((other) => other !== row))}>
                Remove {row}
              </Button>
            </div>
          ))}
        </DialogPopup>
      </Dialog>
    );
  }
  await using screen = await render(<Rows />);
  const button = (row: string) => screen.getByRole("button", { name: `Remove ${row}` });
  (button("three").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("two")).toHaveFocus();
});

it.each(["turns off", "disappears"])(
  "moves near the button that asked for confirmation when it %s",
  async (outcome) => {
    using cleanup = new DisposableStack();
    const controller = createWorkspaceFocusController(document);
    cleanup.defer(() => controller.dispose());
    resetConfirmDialogForTests();
    function Settings() {
      const [cleared, setCleared] = useState(false);
      return (
        <div {...workspaceAreaProps("settings", 1)}>
          <Button>First</Button>
          <Button>Export</Button>
          {cleared && outcome === "disappears" ? null : (
            <Button
              disabled={cleared}
              onClick={async () => setCleared((await requestConfirmDialog("Clear?")) === true)}
            >
              Clear
            </Button>
          )}
        </div>
      );
    }
    await using screen = await render(
      <>
        <Settings />
        <ConfirmDialogHost />
      </>,
    );
    await act(() => screen.getByRole("button", { name: "Clear" }).element().focus());
    await userEvent.keyboard("{Enter}");
    await act(() => screen.getByRole("button", { name: "Confirm" }).element().focus());
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Export" })).toHaveFocus();
  },
);
