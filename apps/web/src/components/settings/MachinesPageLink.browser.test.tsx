import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { MachinesPageLink } from "./MachinesPageLink";

it("links from Machines & access back to the Machines page", async () => {
  await using screen = await render(<MachinesPageLink />, { router: "/settings/connections" });
  const link = screen.getByRole("link", {
    name: "See each machine's load and threads on the Machines page",
  });
  await expect.element(link).toHaveAttribute("href", "/machines");
  await link.click();
  expect(screen.router?.state.location.pathname).toBe("/machines");
});
