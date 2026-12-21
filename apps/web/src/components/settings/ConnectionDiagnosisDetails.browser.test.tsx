import type { ConnectionDiagnosis } from "@t3tools/client-runtime/connection";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ConnectionDiagnosisSummary } from "./ConnectionDiagnosisDetails";

const keyLost: ConnectionDiagnosis = {
  headline: "This device needs to pair with Mac mini again",
  hops: [{ hop: "device", label: "This device", result: "failed" }],
  steps: ["Choose Pair again."],
  facts: [],
  moreInfoUrl: null,
};

describe("ConnectionDiagnosisSummary", () => {
  it("offers Pair again for a device that lost its key", async () => {
    const onPairAgain = vi.fn();
    await using screen = await render(
      <ConnectionDiagnosisSummary
        diagnosis={keyLost}
        retryAt={null}
        attempt={1}
        expanded={false}
        onToggle={() => {}}
        pairAgain={{ pairing: false, onPairAgain }}
      />,
    );

    await screen.getByRole("button", { name: "Pair again" }).click();

    expect(onPairAgain).toHaveBeenCalledTimes(1);
  });

  it("shows the pairing in progress and takes no second press", async () => {
    await using screen = await render(
      <ConnectionDiagnosisSummary
        diagnosis={keyLost}
        retryAt={null}
        attempt={1}
        expanded={false}
        onToggle={() => {}}
        pairAgain={{ pairing: true, onPairAgain: () => {} }}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Pairing…" })).toBeDisabled();
  });

  it("offers no pairing for other failures", async () => {
    await using screen = await render(
      <ConnectionDiagnosisSummary
        diagnosis={keyLost}
        retryAt={null}
        attempt={1}
        expanded={false}
        onToggle={() => {}}
        pairAgain={null}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Details" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Pair again" }))
      .not.toBeInTheDocument();
  });
});
