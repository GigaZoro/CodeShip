import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider, toastManager } from "./toast";
import { TOAST_HOVER_BRIDGE_PX } from "./toast.logic";

const LONG_ERROR =
  "The environment is still applying an earlier change to this thread. Wait for that change to finish, then try again.";

async function resizeWindow(width: number, height: number) {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height) };
}

/** A control fixed in a corner the toast stack can take, like a panel's action bar. */
function addCornerControl(top: number, label = "Retry", edge: "top" | "bottom" = "top") {
  const control = document.createElement("button");
  control.textContent = label;
  Object.assign(control.style, {
    position: "fixed",
    [edge]: `${top}px`,
    right: "40px",
    height: "28px",
  });
  document.body.append(control);
  return { control, [Symbol.dispose]: () => control.remove() };
}

function addToast(title: string) {
  const id = toastManager.add({ type: "error", title, description: LONG_ERROR, timeout: 0 });
  return { [Symbol.dispose]: () => toastManager.close(id) };
}

async function expectControlTakesPointer(control: HTMLElement) {
  await expect
    .poll(() => {
      const box = control.getBoundingClientRect();
      return document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    })
    .toBe(control);
}

describe("toastManager", () => {
  it("copies the full error when the description is a short summary", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const message = "Relay encountered an internal error (upstream_unavailable).";
    const id = toastManager.add({
      type: "error",
      title: "Could not update T3 Connect",
      description: "Could not finish disconnecting. Try again.",
      data: { copyErrorText: message },
    });
    using _toast = { [Symbol.dispose]: () => toastManager.close(id) };

    await page.getByRole("button", { name: "Copy error", exact: true }).click();

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(message));
  });

  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("exposes one Notifications landmark when both toast providers mount", async () => {
    await using _screen = await render(
      <ToastProvider>
        <AnchoredToastProvider>{null}</AnchoredToastProvider>
      </ToastProvider>,
    );

    const notifications = page.getByRole("region", { name: "Notifications" });
    await expect.element(notifications.first()).toBeInTheDocument();
    expect(
      notifications.elements(),
      "only the corner toast viewport should be a Notifications landmark",
    ).toHaveLength(1);
    await expect.element(notifications).toHaveAttribute("data-slot", "toast-viewport");

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
  });

  it("moves a collapsed stack of tall toasts off the focused control on a short window", async () => {
    await using _viewport = await resizeWindow(1280, 480);
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    using corner = addCornerControl(90);
    corner.control.focus();

    using _first = addToast("Failed to restore 1 thread");
    using _second = addToast("Failed to restore 2 threads");
    using _third = addToast("Failed to restore 3 threads");

    await expect
      .element(page.getByRole("region", { name: "Notifications" }))
      .toHaveAttribute("data-position", "bottom-right");
    await expectControlTakesPointer(corner.control);
  });

  it("keeps the pointer gap under a toast clear of the focused control", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    using _toast = addToast("Failed to restore 1 thread");
    const toast = page.getByRole("dialog");
    await expect.element(toast).toBeVisible();
    await Promise.all(
      toast
        .element()
        .getAnimations()
        .map((motion) => motion.finished),
    );
    const toastBox = toast.element().getBoundingClientRect();
    using corner = addCornerControl(toastBox.bottom + TOAST_HOVER_BRIDGE_PX - 1);

    corner.control.focus();

    await expect
      .element(page.getByRole("region", { name: "Notifications" }))
      .toHaveAttribute("data-position", "bottom-right");
    await expectControlTakesPointer(corner.control);
  });

  it("follows keyboard focus away from a control pressed earlier", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const notifications = page.getByRole("region", { name: "Notifications" });
    using _pressed = addCornerControl(40, "Load more", "bottom");
    using corner = addCornerControl(90);
    await page.getByRole("button", { name: "Load more" }).click();
    using _toast = addToast("Failed to restore 1 thread");
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(notifications).toHaveAttribute("data-position", "top-right");

    corner.control.style.top = `${notifications.element().getBoundingClientRect().top + 4}px`;
    await userEvent.keyboard("{Tab}");

    expect(document.activeElement).toBe(corner.control);
    await expect.element(notifications).toHaveAttribute("data-position", "bottom-right");
    await expectControlTakesPointer(corner.control);
  });
});
