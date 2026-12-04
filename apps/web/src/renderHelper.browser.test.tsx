import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../test/render";
import { mockState } from "../test/mockState";

const connection = mockState(true);

function Status() {
  return <p>{connection.use() ? "connected" : "disconnected"}</p>;
}

describe("test render helpers", () => {
  it("refuses a rerender that cannot reach a memoized child", async () => {
    await using screen = await render(<Status />, { router: false });
    await expect(screen.rerender(<Status />)).rejects.toThrow(/mockState/);
  });

  it("reaches a hook below the root through mockState", async () => {
    connection.set(true);
    await using screen = await render(<Status />, { router: false });
    await expect.element(screen.getByText("connected")).toBeVisible();
    await act(() => connection.set(false));
    await expect.element(screen.getByText("disconnected")).toBeVisible();
  });
});
