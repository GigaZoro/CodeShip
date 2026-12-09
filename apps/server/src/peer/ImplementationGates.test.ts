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

  const fullBuffer = { occupied: 1, limit: 4, finishedChanges: 2, mainHealth: "green" } as const;

  it("gates a shared seat on the repository slot it still adds", () => {
    assert.equal(
      implementationGateFailure({
        ...fullBuffer,
        requestedSeats: 0,
        requestedSlots: 1,
        drainsBuffer: false,
      }),
      "landing_buffer_full",
    );
  });

  it("lets a start that adds no repository slot past a full landing buffer", () => {
    assert.isNull(
      implementationGateFailure({
        ...fullBuffer,
        requestedSeats: 1,
        requestedSlots: 0,
        drainsBuffer: false,
      }),
    );
  });

  it("still refuses a draining start the machine has no seat for", () => {
    assert.equal(
      implementationGateFailure({
        ...fullBuffer,
        occupied: 4,
        requestedSeats: 1,
        requestedSlots: 1,
        drainsBuffer: true,
      }),
      "machine_full",
    );
  });
});
