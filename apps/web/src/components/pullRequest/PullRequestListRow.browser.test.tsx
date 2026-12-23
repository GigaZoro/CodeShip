import { page } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { PullRequestChecksPopover } from "./PullRequestChecksPopover";
import { PullRequestRowLines } from "./PullRequestListRow";

import "~/index.css";

const title = "Removing filler words no longer leaves dots in dictated text";

const renderRow = () =>
  render(
    <div className="flex">
      <PullRequestRowLines
        number="#7"
        title={title}
        signals={<PullRequestChecksPopover checksState="passing" checks={[]} />}
      />
    </div>,
  );

it("gives a row title two lines on a phone and one on a wider screen", async () => {
  await page.viewport(320, 720);
  await using screen = await renderRow();
  const text = screen.getByText(title).element();
  const lines = () =>
    Math.round(text.clientHeight / Number.parseFloat(getComputedStyle(text).lineHeight));
  expect(lines()).toBe(2);
  await page.viewport(1280, 720);
  await expect.poll(lines).toBe(1);
});

it("takes a click on the checks mark across the 24px around it", async () => {
  await page.viewport(1280, 720);
  await using screen = await renderRow();
  const mark = screen.getByRole("button", { name: /^Checks:/ }).element();
  const { left, top, width, height } = mark.getBoundingClientRect();
  const [x, y] = [left + width / 2, top + height / 2];
  expect([-11, 11].map((offset) => document.elementFromPoint(x + offset, y))).toEqual([mark, mark]);
});
