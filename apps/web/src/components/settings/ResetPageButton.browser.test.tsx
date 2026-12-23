import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
} from "../../hooks/useSettings";
import { ToastProvider } from "../ui/toast";
import { ResetPageButton } from "./ResetPageButton";
import { SettingsScopeProvider } from "./SettingsScopeContext";

vi.mock(import("../../localApi"), async (original) => {
  const api = { dialogs: { confirm: async () => true } };
  return {
    ...(await original()),
    readLocalApi: () => api as never,
    ensureLocalApi: () => api as never,
  };
});

it("offers the reload a reset language needs, until the reset is undone", async () => {
  using _settings = {
    [Symbol.dispose]: () => __resetClientSettingsPersistenceForTests(),
  };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, language: "uk" });
  await using _screen = await render(
    <ToastProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <ResetPageButton page="/settings/general" onRestored={() => {}} />
      </SettingsScopeProvider>
    </ToastProvider>,
  );
  const reload = page.getByRole("button", { name: "Reload" });

  await page.getByRole("button", { name: "Reset page · General" }).click();
  await expect.element(reload).toBeVisible();
  expect(getClientSettings().language).toBe("system");

  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(reload).not.toBeInTheDocument();
  expect(getClientSettings().language).toBe("uk");
});
