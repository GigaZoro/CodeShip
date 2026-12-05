import { assert, describe, it } from "@effect/vitest";

import {
  deriveMachineBudget,
  implementationGateFailure,
  machineHasSeats,
  repoAllowsImplementation,
} from "./ImplementationGates.ts";

describe("implementation admission", () => {
  it("limits seats by both hardware dimensions and accepts a zero override", () => {
    const gib = 1024 ** 3;
    assert.equal(deriveMachineBudget(32 * gib, 8).limit, 4);
    assert.equal(deriveMachineBudget(12 * gib, 18).limit, 2);
    assert.equal(deriveMachineBudget(32 * gib, 8, "0").limit, 0);
    assert.equal(deriveMachineBudget(32 * gib, 8, "-1").limit, 4);
  });

  it("charges a batch to the local machine", () => {
    assert.isTrue(machineHasSeats(4, 2, 2));
    assert.isFalse(machineHasSeats(4, 3, 2));
  });

  it("blocks new implementation at two buffered changes or on red main", () => {
    assert.isTrue(repoAllowsImplementation(1, false));
    assert.isFalse(repoAllowsImplementation(2, false));
    assert.isFalse(repoAllowsImplementation(0, true));
  });

  it("charges drain work a seat and lets it through on red main", () => {
    const input = {
      occupied: 1,
      limit: 2,
      requested: 1,
      finishedChanges: 2,
      mainHealth: "red",
      memoryShortage: false,
    } as const;
    assert.equal(implementationGateFailure({ ...input, purpose: "implementation" }), "main_red");
    assert.isNull(implementationGateFailure({ ...input, purpose: "broken_main" }));
    assert.isNull(implementationGateFailure({ ...input, purpose: "drain" }));
    assert.equal(
      implementationGateFailure({ ...input, occupied: 2, purpose: "drain" }),
      "machine_full",
    );
  });
});
