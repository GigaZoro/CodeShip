import { assert, describe, it } from "@effect/vitest";

import {
  deriveMachineBudget,
  implementationGateFailure,
  machineHasSeats,
} from "./ImplementationGates.ts";

describe("implementation admission", () => {
  it("limits seats by both hardware dimensions and accepts a zero override", () => {
    const gib = 1024 ** 3;
    assert.equal(deriveMachineBudget(8 * gib, 4).limit, 1);
    assert.equal(deriveMachineBudget(12 * gib, 8).limit, 3);
    assert.equal(deriveMachineBudget(16 * gib, 8).limit, 5);
    assert.equal(deriveMachineBudget(24 * gib, 12).limit, 9);
    assert.equal(deriveMachineBudget(32 * gib, 12).limit, 12);
    assert.equal(deriveMachineBudget(94 * gib, 18).limit, 18);
    assert.equal(deriveMachineBudget(32 * gib, 12, "0").limit, 0);
    assert.equal(deriveMachineBudget(32 * gib, 12, "-1").limit, 12);
  });

  it("charges a batch to the local machine", () => {
    assert.isTrue(machineHasSeats(4, 2, 2));
    assert.isFalse(machineHasSeats(4, 3, 2));
  });

  const greenMain = { occupied: 1, limit: 4, mainHealth: "green" } as const;
  const redMain = { ...greenMain, mainHealth: "red" } as const;

  it("admits a new repository slot on green or unknown main, however much waits to land", () => {
    for (const mainHealth of ["green", "unknown"] as const) {
      assert.isNull(
        implementationGateFailure({
          ...greenMain,
          mainHealth,
          requestedSeats: 1,
          requestedSlots: 1,
          drainsBuffer: false,
        }),
      );
    }
  });

  it("gates a shared seat on the repository slot it still adds", () => {
    assert.equal(
      implementationGateFailure({
        ...redMain,
        requestedSeats: 0,
        requestedSlots: 1,
        drainsBuffer: false,
      }),
      "main_red",
    );
  });

  it("lets a start that adds no repository slot past red main", () => {
    assert.isNull(
      implementationGateFailure({
        ...redMain,
        requestedSeats: 1,
        requestedSlots: 0,
        drainsBuffer: false,
      }),
    );
  });

  it("lets a draining start past red main", () => {
    assert.isNull(
      implementationGateFailure({
        ...redMain,
        requestedSeats: 1,
        requestedSlots: 1,
        drainsBuffer: true,
      }),
    );
  });

  it("reports red main before a full machine, since freed seats do not clear it", () => {
    assert.equal(
      implementationGateFailure({
        ...redMain,
        occupied: 4,
        requestedSeats: 1,
        requestedSlots: 1,
        drainsBuffer: false,
      }),
      "main_red",
    );
  });

  it("still refuses a non-gated seat on a full machine even when main is red", () => {
    assert.equal(
      implementationGateFailure({
        ...redMain,
        occupied: 4,
        requestedSeats: 1,
        requestedSlots: 0,
        drainsBuffer: false,
      }),
      "machine_full",
    );
  });

  it("still refuses a draining start the machine has no seat for", () => {
    assert.equal(
      implementationGateFailure({
        ...redMain,
        occupied: 4,
        requestedSeats: 1,
        requestedSlots: 1,
        drainsBuffer: true,
      }),
      "machine_full",
    );
  });
});
