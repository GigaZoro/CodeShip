import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { resolvePastedPath } from "@t3tools/shared/path";

import { render } from "../../test/render";
import { DraftInput } from "../components/ui/draft-input";

describe("settings draft commits", () => {
  it("preserves an external update when an untouched field loses focus", async () => {
    let saved = "~/";
    const commit = (next: string) => {
      saved = next;
    };
    await using screen = await render(<DraftInput value={saved} onCommit={commit} />);
    const input = screen.getByRole("textbox");
    await input.click();

    saved = "/projects";
    await screen.rerender(<DraftInput value={saved} onCommit={commit} />);
    await userEvent.tab();

    expect(saved).toBe("/projects");
  });

  it("preserves a saved edit when refocused before its server snapshot arrives", async () => {
    let saved = "~/";
    const commit = (next: string) => {
      saved = next;
    };
    await using screen = await render(<DraftInput value="~/" onCommit={commit} />);
    const input = screen.getByRole("textbox");
    await input.fill("/projects");
    await userEvent.tab();
    expect(saved).toBe("/projects");

    await input.click();
    await screen.rerender(<DraftInput value={saved} onCommit={commit} />);
    await userEvent.tab();

    expect(saved).toBe("/projects");
  });

  it("saves on Enter and keeps the field focused, showing the saved value once it arrives", async () => {
    const saves: Array<string> = [];
    const commit = (next: string) => saves.push(next);
    await using screen = await render(<DraftInput value="~/" onCommit={commit} />);
    const input = screen.getByRole("textbox");
    await input.fill("/projects");
    await userEvent.keyboard("{Enter}");
    expect(saves).toEqual(["/projects"]);
    await expect.element(input).toHaveFocus();

    // Nothing arrived, as when the save failed: the same text saves again.
    await input.fill("/projects");
    await userEvent.keyboard("{Enter}");
    expect(saves.splice(1)).toEqual(["/projects"]);

    await screen.rerender(<DraftInput value="/projects" onCommit={commit} />);
    await expect.element(input).toHaveValue("/projects");

    // Going back to the first value is a new edit, and leaving after Enter saves nothing twice.
    await input.fill("~/");
    await userEvent.keyboard("{Enter}");
    await screen.rerender(<DraftInput value="~/" onCommit={commit} />);
    await userEvent.tab();
    expect(saves).toEqual(["/projects", "~/"]);
  });

  it("normalizes each change against the draft before it", async () => {
    let saved = "/mnt/old/";
    const commit = (next: string) => {
      saved = next;
    };
    await using screen = await render(
      <DraftInput value={saved} onCommit={commit} normalizeDraft={resolvePastedPath} />,
    );
    const input = screen.getByRole("textbox");
    await input.fill("/mnt/old//mnt/new");
    await userEvent.tab();
    expect(saved).toBe("/mnt/new");

    await input.fill("");
    await userEvent.type(input, "/tmp/a\\ b");
    await userEvent.tab();
    expect(saved).toBe("/tmp/a\\ b");
  });
});
