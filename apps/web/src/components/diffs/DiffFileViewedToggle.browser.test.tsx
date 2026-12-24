import "~/index.css";

import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { DiffFileViewedContext, DiffFileViewedToggle } from "./DiffFileViewedToggle";

const viewedState = {
  isViewed: () => false,
  isStale: () => false,
  staleDescription: "",
  setFileViewed: () => {},
};

async function labelWidth(panelWidth: number) {
  const screen = await render(
    <div className="@container" style={{ width: panelWidth }}>
      <DiffFileViewedContext value={viewedState}>
        <DiffFileViewedToggle fileKey="a" path="src/a.ts" stat={null} />
      </DiffFileViewedContext>
    </div>,
  );
  return screen.container.querySelector("[data-viewed-toggle]")!.getBoundingClientRect().width;
}

it("gives the room of its hidden text back to the file name in a narrow panel", async () => {
  expect(await labelWidth(281)).toBe(24);
});

it("keeps one column width beside its visible text in a wide panel", async () => {
  expect(await labelWidth(480)).toBe(72);
});
