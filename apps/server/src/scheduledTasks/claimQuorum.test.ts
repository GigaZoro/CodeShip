import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  canRunWith,
  claimDependence,
  type ClaimRoster,
  claimRoster,
  holdsQuorum,
} from "./claimQuorum.ts";

const VPS = EnvironmentId.make("environment-vps");
const VPS2 = EnvironmentId.make("environment-vps-2");
const MAC = EnvironmentId.make("environment-mac");
const MAC2 = EnvironmentId.make("environment-mac-2");
const PC = EnvironmentId.make("environment-pc");
const FLEET = [VPS, VPS2, MAC, MAC2, PC];

const subsets = (ids: ReadonlyArray<EnvironmentId>) =>
  Array.from(
    { length: 2 ** ids.length },
    (_, bits) => new Set(ids.filter((_id, index) => bits & (1 << index))),
  );
/** Every on and off state of the fleet's other machines in which only the PC lets the task run. */
const casesThePcDecides = (roster: ClaimRoster) =>
  subsets(FLEET.filter((id) => id !== PC)).filter(
    (up) => canRunWith(roster, up) !== canRunWith(roster, new Set([...up, PC])),
  );
const of = (roster: ClaimRoster, id: EnvironmentId) =>
  claimDependence(roster).machines.find((machine) => machine.environmentId === id);

// Two disjoint sets of copies never both make a quorum, with or without a witness.
it.each<{
  name: string;
  members: EnvironmentId[];
  witness: EnvironmentId | null;
  held: EnvironmentId[];
  holds: boolean;
}>([
  {
    name: "no witness, one of three",
    members: [VPS, PC, MAC],
    witness: null,
    held: [VPS],
    holds: false,
  },
  {
    name: "no witness, two of three",
    members: [VPS, PC, MAC],
    witness: null,
    held: [PC, MAC],
    holds: true,
  },
  {
    name: "no witness, the first of two",
    members: [PC, MAC],
    witness: null,
    held: [PC],
    holds: true,
  },
  {
    name: "no witness, the second of two",
    members: [PC, MAC],
    witness: null,
    held: [MAC],
    holds: false,
  },
  {
    name: "the witness alone of three",
    members: [VPS, PC, MAC],
    witness: VPS,
    held: [VPS],
    holds: true,
  },
  {
    name: "the two without the witness",
    members: [VPS, PC, MAC],
    witness: VPS,
    held: [PC, MAC],
    holds: false,
  },
  {
    name: "one with the witness",
    members: [VPS, PC, MAC],
    witness: VPS,
    held: [VPS, MAC],
    holds: true,
  },
  {
    name: "one without the witness",
    members: [VPS, PC, MAC],
    witness: VPS,
    held: [MAC],
    holds: false,
  },
  {
    name: "a witness last in the order",
    members: [PC, MAC, VPS],
    witness: VPS,
    held: [VPS],
    holds: true,
  },
  {
    name: "the witness alone of four",
    members: [VPS, PC, MAC, VPS2],
    witness: VPS,
    held: [VPS],
    holds: false,
  },
  {
    name: "three of four without the witness",
    members: [VPS, PC, MAC, VPS2],
    witness: VPS,
    held: [PC, MAC, VPS2],
    holds: true,
  },
  {
    name: "a witness that is no member breaks no tie",
    members: [PC, MAC],
    witness: VPS,
    held: [MAC, VPS],
    holds: false,
  },
  {
    name: "a machine an older order repeats votes once",
    members: [MAC, PC, PC],
    witness: null,
    held: [PC],
    holds: false,
  },
  {
    name: "no members",
    members: [],
    witness: VPS,
    held: [VPS],
    holds: false,
  },
])("quorum: $name", ({ members, witness, held, holds }) => {
  const quorum = (copies: ReadonlyArray<EnvironmentId>) =>
    holdsQuorum({ members, witness }, new Set(copies));
  expect(quorum(held)).toBe(holds);
  if (holds) expect(quorum(members.filter((id) => !held.includes(id)))).toBe(false);
});

// Two servers run critical work, a Mac only votes, and each of the three copies counts once.
const THREE_VOTES: ClaimRoster = {
  order: [VPS, VPS2],
  members: [VPS, VPS2, MAC],
  witness: null,
};
// The shared tasks' rosters on 1 January 2027, before critical work left the PC.
const CANARY: ClaimRoster = {
  order: [MAC, MAC2, VPS, PC, VPS2],
  members: [MAC, MAC2, VPS, PC, VPS2],
  witness: VPS,
};
const DOCTOR: ClaimRoster = { order: [VPS, MAC, PC], members: [VPS, MAC, PC], witness: VPS };
const NO_WITNESS: ClaimRoster = {
  order: [VPS, MAC, PC, VPS2],
  members: [VPS, MAC, PC, VPS2],
  witness: null,
};

it("no two groups that share no machine both hold a quorum", () => {
  for (const roster of [THREE_VOTES, CANARY, DOCTOR, NO_WITNESS]) {
    const groups = subsets(roster.members).filter((held) => holdsQuorum(roster, held));
    for (const a of groups) {
      for (const b of groups) expect(a.isDisjointFrom(b)).toBe(false);
    }
  }
});

describe("three equal votes: both servers and one Mac", () => {
  it("the PC changes nothing, in any state of the other machines", () => {
    expect(casesThePcDecides(THREE_VOTES)).toEqual([]);
    expect(of(THREE_VOTES, PC)).toBeUndefined();
  });

  it("runs with both servers, or with either one and the Mac", () => {
    for (const up of [
      [VPS, VPS2],
      [VPS, MAC],
      [VPS2, MAC],
    ]) {
      expect(canRunWith(THREE_VOTES, new Set(up))).toBe(true);
    }
    for (const id of FLEET) expect(canRunWith(THREE_VOTES, new Set([id]))).toBe(false);
    expect(claimDependence(THREE_VOTES).machines.filter((machine) => machine.required)).toEqual([]);
  });

  it("with both Macs asleep, both servers run it and one alone does not", () => {
    expect(canRunWith(THREE_VOTES, new Set([VPS, VPS2, PC]))).toBe(true);
    expect(canRunWith(THREE_VOTES, new Set([VPS, PC]))).toBe(false);
  });

  it("enough votes run nothing without a machine that may run it", () => {
    const voters = { ...THREE_VOTES, members: [VPS, MAC, MAC2] };
    expect(holdsQuorum(voters, new Set([MAC, MAC2]))).toBe(true);
    expect(canRunWith(voters, new Set([MAC, MAC2, PC]))).toBe(false);
  });

  it("needs two copies that answer and name the same machine", () => {
    // The Mac answers the first server only, and its copy names whichever asked first.
    expect(holdsQuorum(THREE_VOTES, new Set([VPS, MAC]))).toBe(true);
    expect(holdsQuorum(THREE_VOTES, new Set([VPS2]))).toBe(false);
  });
});

describe("the PC decides whether these run", () => {
  it("the canary, when the witness and one other machine are all that is left", () => {
    // The first server is off: the second one and both Macs are too few until the PC is on.
    const withoutVps = new Set([VPS2, MAC, MAC2]);
    expect(canRunWith(CANARY, withoutVps)).toBe(false);
    expect(canRunWith(CANARY, new Set([...withoutVps, PC]))).toBe(true);
    expect(casesThePcDecides(CANARY)).toEqual([new Set([VPS]), withoutVps]);
    expect(claimDependence(CANARY).cases).toBe(16);
    expect(of(CANARY, PC)).toMatchObject({ runs: true, votes: 1, required: false, decides: 2 });
    // Without the PC's vote the same three machines are enough.
    const left = (id: EnvironmentId) => id !== PC;
    const withoutPc = {
      ...CANARY,
      order: CANARY.order.filter(left),
      members: CANARY.members.filter(left),
    };
    expect(canRunWith(withoutPc, withoutVps)).toBe(true);
    expect(casesThePcDecides(withoutPc)).toEqual([]);
  });

  it("a task of four machines and no witness", () => {
    expect(casesThePcDecides(NO_WITNESS).length).toBeGreaterThan(0);
    expect(of(NO_WITNESS, PC)).toMatchObject({ votes: 1, required: false, decides: 2 });
  });

  it("one that joins an order nobody meant it for", () => {
    const stored = { order: [VPS, VPS2, MAC] };
    const roster = (here: EnvironmentId) =>
      claimRoster({ here, linked: FLEET.filter((id) => id !== here), stored, excluded: [MAC2] });
    // Linked but not in the order, it may run the task and has no vote.
    expect(roster(VPS)).toMatchObject({
      order: [VPS, VPS2, MAC, PC],
      members: [VPS, VPS2, MAC],
      joinedOrder: null,
    });
    const joined = roster(PC);
    expect(joined.joinedOrder).toEqual([VPS, VPS2, MAC, MAC2, PC]);
    expect(joined.members).toEqual([VPS, VPS2, MAC, PC]);
    expect(canRunWith(joined, new Set([VPS2, MAC]))).toBe(false);
    expect(canRunWith(joined, new Set([VPS2, MAC, PC]))).toBe(true);
  });
});

it("a backup that cannot win without one machine is no backup", () => {
  // The Mac and the PC are listed after the server, and neither runs the task without it.
  expect(claimDependence(DOCTOR)).toEqual({
    cases: 4,
    machines: [
      { environmentId: VPS, runs: true, votes: 2, required: true, decides: 4 },
      { environmentId: MAC, runs: true, votes: 1, required: false, decides: 0 },
      { environmentId: PC, runs: true, votes: 1, required: false, decides: 0 },
    ],
  });
});

describe("claimRoster", () => {
  it("a witness the task leaves out votes and never runs it", () => {
    const roster = claimRoster({
      here: MAC,
      linked: [VPS, PC],
      stored: { order: [VPS, PC, MAC], witnessEnvironmentId: VPS },
      excluded: [VPS],
    });
    expect(roster).toEqual({
      order: [PC, MAC],
      members: [VPS, PC, MAC],
      witness: VPS,
      joinedOrder: null,
    });
    expect(of(roster, VPS)).toMatchObject({ runs: false, votes: 2, required: true });
  });

  it.each([
    { name: "keeps the witness when only this machine joins", linked: [VPS, PC], witness: VPS },
    { name: "drops it when other machines join too", linked: [VPS, PC, VPS2], witness: null },
  ])("$name", ({ linked, witness }) => {
    const stored = { order: [VPS, PC], witnessEnvironmentId: VPS };
    expect(claimRoster({ here: MAC, linked, stored, excluded: [] })).toMatchObject({
      witness,
      joinedOrder: [VPS, PC, MAC, ...linked.filter((id) => id === VPS2)],
    });
  });

  it("counts no witness its order does not name", () => {
    const stored = { order: [VPS, MAC], witnessEnvironmentId: PC };
    expect(claimRoster({ here: MAC, linked: [VPS, PC], stored, excluded: [] }).witness).toBeNull();
  });

  it("starts an order no machine has stored from the linked machines", () => {
    expect(claimRoster({ here: VPS, linked: [PC, MAC], stored: null, excluded: [] })).toEqual({
      order: [MAC, PC, VPS],
      members: [MAC, PC, VPS],
      witness: null,
      joinedOrder: [MAC, PC, VPS],
    });
  });
});

it("needs no machine in particular when nothing can run it at all", () => {
  const stored = { order: [VPS, MAC], witnessEnvironmentId: VPS };
  const roster = claimRoster({ here: MAC, linked: [VPS], stored, excluded: [VPS, MAC] });
  expect(claimDependence(roster)).toEqual({
    cases: 1,
    machines: [{ environmentId: VPS, runs: false, votes: 2, required: false, decides: 0 }],
  });
});

it("counts no cases past a dozen machines, and still names the ones a task needs", () => {
  const order = Array.from({ length: 13 }, (_, index) =>
    EnvironmentId.make(`environment-${index}`),
  );
  const { cases, machines } = claimDependence({ order, members: order.slice(0, 1), witness: null });
  expect(cases).toBeNull();
  expect(machines.filter((machine) => machine.required)).toEqual([
    { environmentId: order[0], runs: true, votes: 1, required: true, decides: null },
  ]);
});
