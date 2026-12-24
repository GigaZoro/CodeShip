import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { ExpandableText } from "./ExpandableText";

it("opens and folds long text from a 24 px target", async () => {
  await using screen = await render(<ExpandableText text={"line one\nline two"} />);
  const toggle = screen.getByRole("button");
  expect(
    Number.parseFloat(getComputedStyle(toggle.element(), "::after").height),
  ).toBeGreaterThanOrEqual(24);
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
});
