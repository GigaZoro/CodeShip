import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { publishStatusMoment, useStatusMoment } from "./statusMomentStore";

function Probe(props: { threadKey: string }) {
  const playing = useStatusMoment(props.threadKey);
  return <span data-testid="probe">{playing ?? "none"}</span>;
}

describe("useStatusMoment", () => {
  it("plays a moment on a mounted row and never replays it after a remount", async () => {
    await using screen = await render(<Probe key="first" threadKey="env:thread-1" />, {
      // The probe reads no route.
      router: false,
    });
    publishStatusMoment({ key: "env:thread-1", kind: "done", seq: 1 });
    await expect.element(screen.getByTestId("probe")).toHaveTextContent("done");

    await screen.rerender(<Probe key="remounted" threadKey="env:thread-1" />);
    await expect.element(screen.getByTestId("probe")).toHaveTextContent("none");
  });
});
