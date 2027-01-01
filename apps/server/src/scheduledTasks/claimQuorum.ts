import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  defaultScheduledTaskMachineOrder,
  type ScheduledTaskClaimPolicy,
} from "@t3tools/contracts/scheduledTask";

/** Who may run a one-machine task's occurrences, and who keeps the claims that decide it. */
export interface ClaimRoster {
  /** Every machine with a copy this one knows of: the stored order, then the rest. */
  readonly order: ReadonlyArray<EnvironmentId>;
  /**
   * The stored order's machines that keep a copy, and its witness whether or not it does, alike on
   * every machine; they hold the claims.
   */
  readonly members: ReadonlyArray<EnvironmentId>;
  /** A member whose copy counts twice and breaks ties; null: none. */
  readonly witness: EnvironmentId | null;
}

/**
 * A task's roster as this machine counts it. Every machine must count the same members, so one
 * missing from the stored order joins it with its linked machines, in the order every machine
 * derives alike. `joinedOrder` is that order, for the scheduler to store; null: already in it.
 */
export const claimRoster = (input: {
  readonly here: EnvironmentId;
  readonly linked: ReadonlyArray<EnvironmentId>;
  readonly stored: Pick<ClaimRoster, "order" | "witness">;
  readonly excluded: ReadonlyArray<EnvironmentId>;
}): ClaimRoster & { readonly joinedOrder: ReadonlyArray<EnvironmentId> | null } => {
  const { here, stored } = input;
  const added = defaultScheduledTaskMachineOrder([here, ...input.linked]).filter(
    (id) => !stored.order.includes(id),
  );
  const order = [...stored.order, ...added];
  const joinedOrder = added.includes(here) ? order : null;
  // Other machines appended unasked have not confirmed the witness, and joining can't wait on them.
  const witness = joinedOrder !== null && added.length > 1 ? null : stored.witness;
  const excluded = new Set(input.excluded);
  return {
    order: order.filter((id) => !excluded.has(id)),
    // A witness the task excludes keeps no copy and never runs it, but still answers claims.
    members: (joinedOrder ?? stored.order).filter((id) => !excluded.has(id) || id === witness),
    witness,
    joinedOrder,
  };
};

/** The roster of a task with a claim policy: what is linked, online or in the order plays no part. */
export const policyRoster = (
  policy: Pick<ScheduledTaskClaimPolicy, "voters" | "runners">,
  excluded: ReadonlyArray<EnvironmentId>,
): ClaimRoster => ({
  order: policy.runners.filter((id) => !excluded.includes(id)),
  members: policy.voters.map((voter) => voter.environmentId),
  witness: null,
});

// An order an older version stored may repeat a machine; each machine votes once.
const claimVotes = ({ members, witness }: Pick<ClaimRoster, "members" | "witness">) =>
  new Map(members.map((id) => [id, id === witness ? 2 : 1]));

/**
 * Whether the claim copies `held` are a quorum of the members: more than half the votes, or half
 * with the tie-breaker. The witness has two votes and breaks ties; without one, every member has
 * one and the first breaks ties. Two disjoint sets can't both reach it, and each copy names one
 * holder, so no two machines both hold an occurrence.
 */
export const holdsQuorum = (
  roster: Pick<ClaimRoster, "members" | "witness">,
  held: ReadonlySet<EnvironmentId>,
) => {
  const votes = claimVotes(roster);
  const [first] = votes.keys();
  if (first === undefined) return false;
  const { witness } = roster;
  const tieBreaker = witness !== null && votes.has(witness) ? witness : first;
  let total = 0;
  let count = 0;
  for (const [id, vote] of votes) {
    total += vote;
    if (held.has(id)) count += vote;
  }
  return count * 2 > total || (count * 2 === total && held.has(tieBreaker));
};

/** Whether a free occurrence can run while only the machines `up` are on, all reaching each other. */
export const canRunWith = (roster: ClaimRoster, up: ReadonlySet<EnvironmentId>) =>
  roster.order.some((id) => up.has(id)) && holdsQuorum(roster, up);

export interface MachineDependence {
  readonly environmentId: EnvironmentId;
  /** It may run the task; false for a witness the task leaves out. */
  readonly runs: boolean;
  /** 0: it keeps no claims, so it only runs the task. */
  readonly votes: number;
  /** With this machine off and every other one on, the task cannot run. */
  readonly required: boolean;
  /** In how many of the roster's cases the task runs only while this machine is on. */
  readonly decides: number | null;
}

// Each more machine doubles the cases. No fleet comes near this; past it only `decides` is missing.
const MAX_COUNTED_MACHINES = 12;

/**
 * What a task's runs depend on, from the vote the scheduler itself takes. A case is one
 * combination of the other machines being on or off; `cases` is how many each machine has, null
 * with too many machines to count.
 */
export const claimDependence = (
  roster: ClaimRoster,
): { readonly cases: number | null; readonly machines: ReadonlyArray<MachineDependence> } => {
  const ids = [...new Set([...roster.order, ...roster.members])];
  const votes = claimVotes(roster);
  const runs = new Set(roster.order);
  const counted = ids.length <= MAX_COUNTED_MACHINES;
  // Bit i of a case: machine i is on.
  const runsIn = counted
    ? Array.from({ length: 2 ** ids.length }, (_, on) =>
        canRunWith(roster, new Set(ids.filter((_id, index) => on & (1 << index)))),
      )
    : [];
  return {
    cases: counted && ids.length > 0 ? 2 ** (ids.length - 1) : null,
    machines: ids.map((environmentId, index) => ({
      environmentId,
      runs: runs.has(environmentId),
      votes: votes.get(environmentId) ?? 0,
      required: !canRunWith(roster, new Set(ids.filter((id) => id !== environmentId))),
      decides: counted
        ? runsIn.filter((runsOn, on) => on & (1 << index) && runsOn && !runsIn[on ^ (1 << index)])
            .length
        : null,
    })),
  };
};
