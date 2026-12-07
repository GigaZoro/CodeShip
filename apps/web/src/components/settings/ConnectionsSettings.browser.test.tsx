import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ConnectionsSettings } from "./ConnectionsSettings";

vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: () => [{ environmentId: EnvironmentId.make("mac"), label: "mac" }] as never,
}));

it("shows the linked environments settings in the map view", async () => {
  await page.viewport(1280, 900);
  await using screen = await render(<ConnectionsSettings />, { router: "/settings/connections" });

  await expect
    .element(screen.getByRole("button", { name: "Map", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("heading", { name: "Linked environments", exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Linked environments", exact: true }))
    .toBeVisible();
});
