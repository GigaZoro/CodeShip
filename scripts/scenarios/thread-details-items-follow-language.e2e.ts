import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Thread details items follow the Ukrainian language setting",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap({ timeout: 120_000 });
    await screen.getByText("Українська", { exact: true }).tap();
    await screen.getByLabel("Мова", { exact: true }).waitFor();

    await t3.open("/settings/appearance");
    await screen
      .getByRole("button", /^Відомості про чат: увімкнено \d+ із \d+$/)
      .tap({ timeout: 120_000 });
    await screen.getByText("Показувати в подробицях чату", { exact: true }).waitFor();

    await app.screenshot("ukrainian-thread-details-options");
    await expect(screen.getByRole("menuitemcheckbox", "Tasks", { exact: true })).toHaveCount(0);
    await expect(screen.getByRole("menuitemcheckbox", "Завдання", { exact: true })).toHaveCount(1);
  },
);
