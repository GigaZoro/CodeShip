import { useState, type FormEvent } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { Button } from "./button";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "./dialog";

function Saver({ onSave }: { readonly onSave: () => void }) {
  const [saving, setSaving] = useState(false);
  return (
    <Button
      pending={saving}
      onClick={() => {
        onSave();
        setSaving(true);
      }}
    >
      Save
    </Button>
  );
}

it("keeps keyboard focus and ignores presses once its action is pending", async () => {
  const onSave = vi.fn();
  await using screen = await render(<Saver onSave={onSave} />);
  const save = screen.getByRole("button", { name: "Save" });
  (save.element() as HTMLButtonElement).focus();

  await userEvent.keyboard("{Enter}");
  await expect.element(save).toHaveAttribute("aria-busy", "true");
  await userEvent.keyboard("{Enter}");
  await save.click({ force: true });

  expect(onSave).toHaveBeenCalledTimes(1);
  await expect.element(save).toHaveAttribute("aria-disabled", "true");
  await expect.element(save).toHaveFocus();
});

it("does not submit its form while pending", async () => {
  const onSubmit = vi.fn((event: FormEvent) => event.preventDefault());
  await using screen = await render(
    <form onSubmit={onSubmit}>
      <input aria-label="Callback" />
      <Button type="submit" pending>
        Continue
      </Button>
    </form>,
  );
  await screen.getByRole("textbox", { name: "Callback" }).click();

  await userEvent.keyboard("{Enter}");
  await screen.getByRole("button", { name: "Continue" }).click({ force: true });

  expect(onSubmit).not.toHaveBeenCalled();
});

it("stops the press handler a Base UI parent adds", async () => {
  await using screen = await render(
    <Dialog>
      <DialogTrigger render={<Button pending />}>Open</DialogTrigger>
      <DialogPopup>
        <DialogTitle>Opened</DialogTitle>
      </DialogPopup>
    </Dialog>,
  );

  await screen.getByRole("button", { name: "Open" }).click({ force: true });

  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});
