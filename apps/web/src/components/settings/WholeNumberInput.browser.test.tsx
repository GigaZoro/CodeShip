import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SettingsTestWorkspace } from "./settingsTestWorkspace";
import { WholeNumberInput } from "./WholeNumberInput";

it("saves only the finished number, says what is allowed and keeps Escape to the field", async () => {
  const onCommit = vi.fn();
  await using screen = await render(
    <SettingsTestWorkspace>
      <WholeNumberInput value={12} min={2} max={720} label="Hours idle" onCommit={onCommit} />
    </SettingsTestWorkspace>,
  );
  const input = screen.getByRole("spinbutton", { name: "Hours idle" });
  await expect.element(input).toHaveAccessibleDescription("2 to 720");

  await userEvent.fill(input, "7");
  await userEvent.type(input, "2");
  expect(onCommit).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(onCommit.mock.calls.map(([hours]) => hours)).toEqual([72]);

  await userEvent.fill(input, "900");
  await expect.element(input).toBeInvalid();
  await userEvent.keyboard("{Escape}");
  await expect.element(input).toHaveValue(72);
  await expect.element(input).toBeValid();
  expect(screen.getByLabelText("Settings content").element().dataset).not.toHaveProperty(
    "unhandledEscape",
  );
});
