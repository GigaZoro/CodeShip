import { expect, it } from "vite-plus/test";

import { headingOutlineProblems } from "../../test/headingOutline";
import { render } from "../../test/render";

it("accepts an outline that descends one level at a time", async () => {
  await using screen = await render(
    <>
      <h1>a</h1>
      <h2>b</h2>
      <h3>c</h3>
      <h2>d</h2>
    </>,
  );
  expect(headingOutlineProblems(screen.container)).toEqual([]);
});

it("reports a visible h3 that follows a hidden h2", async () => {
  await using screen = await render(
    <>
      <h1>a</h1>
      <h2 hidden>b</h2>
      <h3>c</h3>
    </>,
  );
  expect(headingOutlineProblems(screen.container)).toEqual(['h3 "c" follows h1']);
});

it("ignores aria-hidden and display:none headings, and headings inside them", async () => {
  await using screen = await render(
    <>
      <h1>a</h1>
      <div aria-hidden="true">
        <h2>b</h2>
      </div>
      <div style={{ display: "none" }}>
        <h2>c</h2>
      </div>
      <h3>d</h3>
    </>,
  );
  expect(headingOutlineProblems(screen.container)).toEqual(['h3 "d" follows h1']);
});

it("reads role=heading with aria-level", async () => {
  await using screen = await render(
    <>
      <h1>a</h1>
      <div role="heading" aria-level={3}>
        b
      </div>
    </>,
  );
  expect(headingOutlineProblems(screen.container)).toEqual(['h3 "b" follows h1']);
});
