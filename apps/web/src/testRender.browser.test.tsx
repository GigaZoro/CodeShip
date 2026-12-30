import { createPortal } from "react-dom";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../test/render";

it("a screen finds what it rendered after something ahead of it left the page", async () => {
  const leftover = document.createElement("div");
  document.body.append(leftover);
  await using screen = await render(<p>Rendered</p>);
  leftover.remove();
  expect(screen.getByText("Rendered").query()).toBe(screen.container.querySelector("p"));
  expect(screen.locator.query()).toBe(screen.container);
});

it("a screen finds nothing that is drawn outside its container, which `page` does", async () => {
  await using screen = await render(createPortal(<p>Drawn outside</p>, document.body));
  expect(page.getByText("Drawn outside").query()).not.toBeNull();
  expect(screen.getByText("Drawn outside").query()).toBeNull();
});
