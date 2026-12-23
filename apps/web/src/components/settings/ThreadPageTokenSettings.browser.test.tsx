import { DEFAULT_UNIFIED_SETTINGS, EnvironmentId, type UnifiedSettings } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { createWorkspaceFocusController } from "../../lib/workspaceFocus";
import { SettingsTestWorkspace } from "./settingsTestWorkspace";

const mocks = vi.hoisted(() => ({ updateSettings: vi.fn() }));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => mocks.updateSettings) as never,
}));
vi.mock(import("../../hooks/useSettings"), () => ({
  useEnvironmentSettings: ((_: EnvironmentId, select: (settings: UnifiedSettings) => unknown) =>
    select(DEFAULT_UNIFIED_SETTINGS)) as never,
}));
vi.mock(import("../../state/manualSteps"), () => ({
  useManualSteps: () => ({ state: null, refresh: () => {} }),
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { ThreadPageTokenForm } from "./ThreadPageTokenSettings";

it.each(["ThreadPage token", "Save"])("keeps focus on %s while the token saves", async (name) => {
  using cleanup = new DisposableStack();
  const controller = createWorkspaceFocusController(document);
  cleanup.defer(() => controller.dispose());
  const saving = Promise.withResolvers<{ _tag: string }>();
  mocks.updateSettings.mockReset().mockReturnValue(saving.promise);
  await using screen = await render(
    <SettingsTestWorkspace>
      <ThreadPageTokenForm environmentId={EnvironmentId.make("local")} machineLabel={null} />
    </SettingsTestWorkspace>,
  );
  const token = screen.getByLabelText("ThreadPage token");
  await userEvent.fill(token, "fake");
  const pressed = name === "Save" ? screen.getByRole("button", { name }) : token;
  (pressed.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Enter}");
  expect(mocks.updateSettings).toHaveBeenCalledTimes(1);
  await expect.element(token).toHaveAttribute("readonly");
  await expect.element(pressed).toHaveFocus();

  saving.resolve({ _tag: "Success" });
  await expect.element(token).toHaveValue("");
  await expect.element(token).not.toHaveAttribute("readonly");
  await expect.element(pressed).toHaveFocus();
});
