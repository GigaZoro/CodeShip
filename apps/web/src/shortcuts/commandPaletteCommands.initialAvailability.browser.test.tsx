import { navigationMenuAction } from "@t3tools/shared/navigationDestinations";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { installCommandPaletteCommands } from "./commandPaletteCommands";
import { dispatchMenuAction } from "./dispatcher";

// Kept in its own file so no other test has recorded availability in this module graph.
describe("desktop menu actions before the renderer reports availability", () => {
  it("ignores go:pull-requests until the first record, but opens pages that need no capability", async () => {
    await using screen = await render(null, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(installCommandPaletteCommands(screen.router!));
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    dispatchMenuAction(navigationMenuAction("pull-requests"));
    expect(navigate).not.toHaveBeenCalled();

    dispatchMenuAction(navigationMenuAction("machines"));
    expect(navigate).toHaveBeenCalledWith({ to: "/machines" });
  });
});
