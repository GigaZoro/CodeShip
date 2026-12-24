import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { FoldedSettingsSection } from "./FoldedSettingsSection";

it("shows the whole title and summary on a narrow screen", async () => {
  await using screen = await render(
    <div style={{ width: 288 }}>
      <FoldedSettingsSection
        id="last-run"
        title="Останній запуск очищення"
        summary="очищення не знадобилося на жодній машині"
      >
        Details
      </FoldedSettingsSection>
    </div>,
  );
  const button = screen.getByRole("button").element();
  const right = button.getBoundingClientRect().right;
  for (const text of button.querySelectorAll("span")) {
    expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
    expect(text.getBoundingClientRect().right).toBeLessThanOrEqual(right);
  }
});
