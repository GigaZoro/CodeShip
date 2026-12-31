import * as DateTime from "effect/DateTime";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import type { AutoQuotaEntitlement, AutoQuotaRoute } from "./autoQuotaCapacity.ts";
import {
  autoQuotaChargeIntervals,
  autoQuotaSeriesKey,
  estimateAutoQuotaConsumption,
  observedAutoQuotaRefill,
  type AutoQuotaInterval,
} from "./autoQuotaCalibration.ts";
import {
  chooseAutoQuotaRoute,
  compareAutoQuotaChoices,
  prepareAutoQuotaCandidates,
  type AutoQuotaCandidate,
  type AutoQuotaPoolFacts,
  type AutoQuotaPolicyTime,
} from "./autoQuotaPolicy.ts";
import {
  replayAutoQuotaChoices,
  summarizeAutoQuotaOutcomes,
  type AutoQuotaOutcome,
} from "./autoQuotaReplay.ts";

const min = 60_000,
  hour = 60 * min;
const now = 24 * hour;
const time: AutoQuotaPolicyTime = {
  nowMs: now,
  epochStartMs: now,
  expiryHorizonMs: hour,
  flexibleArrivalsPerHour: 6,
};
const workClass = "interactive";
type Meter = {
  jobs: number;
  full?: number;
  resetMinutes?: number;
  refill?: "renew" | number | null;
  fixed?: number;
  reserved?: number;
  pending?: number;
  delay?: number;
};
function candidate(
  driver: string,
  meters: Meter[] = [],
  opts: {
    account?: string;
    instance?: string;
    model?: string;
    accepted?: number;
    prospective?: number;
    credits?: boolean;
    known?: boolean;
    epochStarts?: number;
  } = {},
): AutoQuotaCandidate {
  const account = opts.account ?? driver;
  const selection = {
    instanceId: ProviderInstanceId.make(opts.instance ?? account),
    model: opts.model ?? "default",
  };
  const windows = meters.map((m, i) => ({
    id: "pool" + i,
    definitionKey: account + "/pool" + i,
    scope: "account" as const,
    evidence: "measured" as const,
    observedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    remainingPercent: (100 * m.jobs) / (m.full ?? 100),
    resetsAt:
      m.resetMinutes === undefined
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(now + m.resetMinutes * min)),
    timeToResetMs: m.resetMinutes === undefined ? null : m.resetMinutes * min,
  }));
  const route: AutoQuotaRoute = {
    selection,
    windows,
    inventory: windows.length ? "measured" : "unknown",
    recovery: { kind: "ready" },
    onCredits: opts.credits ?? false,
  };
  const entitlement: AutoQuotaEntitlement = {
    driver: ProviderDriverKind.make(driver),
    key: account,
    routes: [route],
  };
  const pools = new Map(
    windows.map((w, i) => {
      const m = meters[i]!;
      return [
        w.definitionKey,
        {
          calibration:
            opts.known === false
              ? null
              : {
                  series: autoQuotaSeriesKey(w.definitionKey, selection, workClass),
                  percentPerTurn: 100 / (m.full ?? 100),
                  fixedTurnsPerHour: m.fixed ?? 0,
                  chargeDelayMs: m.delay ?? min,
                  intervals: 4,
                },
          outstandingTurns: m.pending ?? 0,
          protectedTurns: m.reserved ?? 0,
          refill:
            m.refill === null
              ? null
              : typeof m.refill === "number"
                ? { kind: "add", percent: m.refill }
                : { kind: "renew" },
        } satisfies AutoQuotaPoolFacts,
      ];
    }),
  );
  return prepareAutoQuotaCandidates([entitlement], workClass, () => ({
    pools,
    knownChargePath: true,
    needsSignIn: false,
    acceptedContributionsLost: opts.accepted ?? 0,
    prospectiveContributionsLost: opts.prospective ?? 0,
    flexibleStartsInEpoch: opts.epochStarts ?? 0,
    lastJobFailed: false,
    lastEntitlementStart: null,
    lastInstanceStart: null,
    lastProviderStart: null,
  }))[0]!;
}

const driverOf = (route: AutoQuotaCandidate) => route.entitlement.driver;
function replayStarts(
  initial: AutoQuotaCandidate[],
  count: number,
  nameOf: (route: AutoQuotaCandidate) => string = driverOf,
) {
  let candidates = initial;
  const starts: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = chooseAutoQuotaRoute(candidates, time)!.winner;
    starts.push(nameOf(r));
    candidates = candidates.map((c) => {
      const sameEntitlement =
        c.entitlement.key === r.entitlement.key && driverOf(c) === driverOf(r);
      return {
        ...c,
        facts: {
          ...c.facts,
          flexibleStartsInEpoch: c.facts.flexibleStartsInEpoch + Number(sameEntitlement),
          // Zero means never used.
          lastEntitlementStart: sameEntitlement ? i + 1 : c.facts.lastEntitlementStart,
          lastInstanceStart:
            c.route.selection.instanceId === r.route.selection.instanceId
              ? i
              : c.facts.lastInstanceStart,
          lastProviderStart: driverOf(c) === driverOf(r) ? i : c.facts.lastProviderStart,
        },
        budgets:
          c.budgets?.map((w) => ({ ...w, remaining: w.remaining - Number(sameEntitlement) })) ??
          null,
      };
    });
  }
  return starts;
}

describe("Auto quota routing", () => {
  it("does not give uncertain workflow reservations a weekly deadline advantage", () => {
    const other = candidate("a", [{ jobs: 4 }], { prospective: 1 });
    const plan = candidate("b", [{ jobs: 4, resetMinutes: 45 }], { known: false });
    const unpriced = {
      ...plan,
      route: { ...plan.route, planResetMs: now + 45 * min },
      facts: {
        ...plan.facts,
        prospectiveContributionsLost: null,
        pools: new Map(
          [...plan.facts.pools].map(([key, pool]) => [key, { ...pool, protectedTurns: null }]),
        ),
      },
    };
    expect(chooseAutoQuotaRoute([other, unpriced], time)).toMatchObject({
      winner: other,
      effectiveResetAtMs: null,
      comparisonUnavailable: false,
    });
    expect(
      chooseAutoQuotaRoute(
        [other, { ...unpriced, facts: { ...unpriced.facts, prospectiveContributionsLost: 1 } }],
        time,
      )?.effectiveResetAtMs,
    ).toBeNull();
  });

  it("uses a declared weekly deadline without a refill history only when the charge fits", () => {
    const other = candidate("a");
    const pick = (meter: Partial<Meter>, known = true) => {
      const plan = candidate("b", [{ jobs: 5, resetMinutes: 45, refill: null, ...meter }], {
        known,
      });
      return chooseAutoQuotaRoute(
        [
          other,
          {
            ...plan,
            route: { ...plan.route, planResetMs: now + 45 * min },
          },
        ],
        time,
      )!;
    };
    expect(pick({}).reason).toBe("upcoming_reset");
    expect(pick({ delay: 46 * min }).effectiveResetAtMs).toBeNull();
    expect(pick({ reserved: 5 }).effectiveResetAtMs).toBeNull();
    expect(pick({ pending: 1 }, false).effectiveResetAtMs).toBeNull();
    expect(pick({}, false).reason).toBe("upcoming_reset");
  });

  it("paces uncalibrated allowance after outstanding turns and real reservations without an arrival sample", () => {
    const first = { ...time, flexibleArrivalsPerHour: null };
    const reserved = candidate("a", [{ jobs: 80, reserved: 75 }], { known: false });
    const busy = candidate("b", [{ jobs: 65, pending: 35 }], { known: false });
    const idle = candidate("c", [{ jobs: 45 }], { known: false });
    const full = candidate("d", [{ jobs: 40, reserved: 40 }]);
    expect(chooseAutoQuotaRoute([reserved, busy, idle, full], first)).toMatchObject({
      winner: idle,
      reason: "depletion_balance",
      comparisonUnavailable: false,
    });
    const unread = candidate("unknown");
    expect(chooseAutoQuotaRoute([full, unread], first)?.winner).toBe(unread);
    expect(chooseAutoQuotaRoute([full], first)?.winner).toBe(full);
  });

  it("scores separate pools on one instance before choosing between profiles", () => {
    const pool = (model: string, jobs: number) => {
      const c = candidate("same", [{ jobs }], { known: false });
      const key = "pool/" + model;
      return {
        ...c,
        route: {
          ...c.route,
          selection: { ...c.route.selection, model },
          windows: c.route.windows.map((w) => ({ ...w, definitionKey: key })),
        },
        facts: {
          ...c.facts,
          pools: new Map([[key, [...c.facts.pools.values()][0]!]]),
        },
      };
    };
    const a = pool("a", 20);
    const b = pool("b", 90);
    for (const routes of [
      [a, b],
      [b, a],
    ]) {
      expect(chooseAutoQuotaRoute(routes, time)?.winner).toBe(b);
      expect(
        chooseAutoQuotaRoute(routes, time, undefined, (r) => ({
          tierDistance: r === a ? 0 : 1,
          version: null,
        }))?.winner,
      ).toBe(a);
    }
  });

  it("charges one active job once and uses committed recency before the request tie-break", () => {
    const first = { ...time, flexibleArrivalsPerHour: null };
    const active = candidate("a", [{ jobs: 80, pending: 1 }], { known: false });
    const busy = {
      ...active,
      facts: {
        ...active.facts,
        pools: new Map(
          [...active.facts.pools].map(
            ([key, value]) => [key, { ...value, activeRuns: 1 }] as const,
          ),
        ),
      },
    };
    const idle = candidate("b", [{ jobs: 76 }], { known: false });
    const result = chooseAutoQuotaRoute([busy, idle], first)!;
    expect(result.winner).toBe(idle);
    expect(result.replay.rows[0]?.room).toBe(74);
    const peer = candidate("c", [{ jobs: 76 }], { known: false });
    const recent = { ...peer, facts: { ...peer.facts, lastEntitlementStart: now - 1 } };
    const winners = new Set<string>();
    for (let i = 0; i < 16; i++) {
      const pick = (routes: AutoQuotaCandidate[]) =>
        chooseAutoQuotaRoute(routes, first, undefined, undefined, "request-" + i)!.winner;
      expect(pick([recent, idle])).toBe(idle);
      const winner = pick([peer, idle]);
      expect(pick([idle, peer])).toBe(winner);
      winners.add(driverOf(winner));
    }
    expect(winners.size).toBe(2);
  });

  it("gives a shared pool the same chance in a tie when a second alias is connected", () => {
    const primary = candidate("a", [{ jobs: 75 }]);
    const alias = candidate("a", [{ jobs: 75 }], { instance: "a-copy" });
    const peer = candidate("b", [{ jobs: 75 }]);
    for (let i = 0; i < 32; i++) {
      const pick = (routes: AutoQuotaCandidate[]) =>
        chooseAutoQuotaRoute(routes, time, undefined, undefined, "tie-" + i)!.winner.entitlement
          .key;
      const expected = pick([primary, peer]);
      expect(pick([primary, alias, peer])).toBe(expected);
      expect(pick([peer, alias, primary])).toBe(expected);
    }
  });

  it("keeps an older model version only while it is more reliable than every newer one (AB#20557)", () => {
    const older = candidate("a", [{ jobs: 90, resetMinutes: 30 }]);
    const newer = candidate("b", [{ jobs: 50 }]);
    const pick = (next: AutoQuotaCandidate, old = older, family = "opus") =>
      chooseAutoQuotaRoute([old, next], time, undefined, (c) => ({
        tierDistance: 0,
        version: c === old ? { family: "opus", version: "5.9" } : { family, version: "5.10" },
      }))?.winner;
    const costly = { ...newer, facts: { ...newer.facts, prospectiveContributionsLost: 1 } };
    const failed = (c: AutoQuotaCandidate) => ({
      ...c,
      facts: { ...c.facts, lastJobFailed: true },
    });
    const draining = (c: AutoQuotaCandidate) => ({
      ...c,
      route: { ...c.route, softDraining: true },
    });
    const newerDraining = draining(newer);
    const newerFailed = failed(newer);

    expect(pick(newer)).toBe(newer);
    expect(pick(costly)).toBe(costly);
    expect(pick(newerFailed)).toBe(older);
    expect(pick(newerDraining)).toBe(older);
    // An older version in the same trouble, or a worse one, has nothing to offer.
    expect(pick(newerDraining, draining(older))).toBe(newerDraining);
    expect(pick(newerFailed, failed(older))).toBe(newerFailed);
    expect(pick(newerDraining, failed(older))).toBe(newerDraining);
    // Another family is no newer version of this one, so the reset still decides.
    expect(pick(newer, older, "astra")).toBe(older);
  });

  it("without a request gives a tie to the allowance whose best route is listed first", () => {
    const worse = candidate("a", [{ jobs: 50 }], { known: false });
    const best = candidate("a", [{ jobs: 90 }], { known: false });
    const other = candidate("b", [{ jobs: 90 }], { known: false });
    expect(chooseAutoQuotaRoute([worse, other, best], time)?.winner).toBe(other);
    expect(chooseAutoQuotaRoute([worse, best, other], time)?.winner).toBe(best);
  });

  it("names the same other account as before when no two versions compete (AB#20557)", () => {
    const login = (instance: string, account: string, jobs: number, resetHours?: number) => {
      const base = candidate("codex", [{ jobs }], { account, instance, known: false });
      if (resetHours === undefined) return base;
      return { ...base, route: { ...base.route, planResetMs: now + resetHours * hour } };
    };
    const unread = login("one", "same", 50);
    const read = login("two", "same", 50, 96);
    const due = login("three", "other", 20, 48);
    const choice = (requestId?: string) =>
      chooseAutoQuotaRoute([unread, read, due], time, undefined, undefined, requestId);
    // Without a request the login listed first answers for its allowance.
    expect(choice()).toMatchObject({
      winner: due,
      alternative: unread,
      reason: "upcoming_reset",
      alternativeResetAtMs: null,
    });
    expect(choice("request")).toMatchObject({
      winner: due,
      alternative: read,
      reason: "upcoming_reset",
      alternativeResetAtMs: now + 96 * hour,
    });
  });

  it("without a request counts an allowance by the login listed first, used up or not", () => {
    // Its running jobs leave no headroom, though most of the allowance is unspent.
    const login = (instance: string, usedUp: boolean): AutoQuotaCandidate => {
      const base = candidate("codex", [{ jobs: 90 }], { account: "busy", instance });
      const pools = [...base.facts.pools].map(
        ([key, pool]) => [key, { ...pool, activeRuns: 100 }] as const,
      );
      return {
        ...base,
        route: {
          ...base.route,
          softDraining: true,
          ...(usedUp ? { recovery: { kind: "unknown" as const } } : {}),
        },
        facts: { ...base.facts, pools: new Map(pools) },
      };
    };
    const codex = candidate("codex", [{ jobs: 40 }], { account: "free" });
    const claude = candidate("claude", [{ jobs: 50 }]);
    const winner = (...busy: AutoQuotaCandidate[]) =>
      chooseAutoQuotaRoute([codex, claude, ...busy], time)?.winner;
    expect(winner(login("one", false), login("two", true))).toBe(codex);
    expect(winner(login("one", true), login("two", false))).toBe(claude);
  });

  it("keeps healthy, unread and draining candidates in separate ranks even if a prospective seat is unknown", () => {
    const healthy = candidate("c", [{ jobs: 50 }]);
    const unread = candidate("b");
    const thin = candidate("a", [{ jobs: 1.75 }]);
    const draining = { ...thin, route: { ...thin.route, softDraining: true } };
    const speculative = {
      ...healthy,
      facts: { ...healthy.facts, prospectiveContributionsLost: null },
    };
    expect(chooseAutoQuotaRoute([draining, unread, speculative], time)?.winner).toBe(speculative);
    expect(chooseAutoQuotaRoute([draining, unread], time)?.winner).toBe(unread);
    expect(chooseAutoQuotaRoute([draining], time)?.winner).toBe(draining);
    const needed = { ...healthy, facts: { ...healthy.facts, acceptedContributionsLost: null } };
    expect(chooseAutoQuotaRoute([draining, needed], time)?.winner).toBe(draining);
  });

  it("gives near expiry priority only when charging before it preserves effective room after every required pool and workflow", () => {
    const other = candidate("healthy", [{ jobs: 50 }]);
    const expiring = (
      weekly: number,
      opts: Parameters<typeof candidate>[2] = {},
      short: Partial<Meter> = {},
    ) =>
      candidate(
        "opus",
        [
          { jobs: 4, full: 10, resetMinutes: 40, reserved: 2, ...short },
          { jobs: weekly, full: 100, resetMinutes: 240, reserved: 2 },
        ],
        opts,
      );
    const assigned = (c: AutoQuotaCandidate) => chooseAutoQuotaRoute([c, other], time)!;
    expect(assigned(expiring(20))).toMatchObject({
      reason: "upcoming_reset",
      effectiveResetAtMs: now + 40 * min,
      alternativeResetAtMs: null,
    });
    const later = chooseAutoQuotaRoute(
      [
        candidate("opus", [{ jobs: 4, full: 10, resetMinutes: 40, reserved: 2 }]),
        candidate("sonnet", [{ jobs: 4, full: 10, resetMinutes: 55, reserved: 2 }]),
      ],
      time,
    )!;
    expect(later.reason).toBe("upcoming_reset");
    expect(later.effectiveResetAtMs).toBe(now + 40 * min);
    expect(later.alternativeResetAtMs).toBe(now + 55 * min);
    expect(assigned(expiring(2, { accepted: 1 })).winner).toBe(other);
    expect(assigned(expiring(20, { prospective: 1 })).winner).toBe(other);
    expect(assigned(expiring(20, {}, { delay: 41 * min })).effectiveResetAtMs).toBeNull();
    expect(assigned(expiring(20, {}, { refill: 10 })).effectiveResetAtMs).toBeNull();
    expect(assigned(expiring(20, {}, { refill: null })).effectiveResetAtMs).toBeNull();
    expect(assigned(expiring(20, {}, { pending: 2 })).effectiveResetAtMs).toBeNull();
    expect(chooseAutoQuotaRoute([expiring(2, { accepted: 1 })], time)?.reason).toBe(
      "only_available",
    );
  });

  it("balances the pace of unique entitlements across a burst and leaves a pinned bottleneck to its fixed work", () => {
    const measured = [
      candidate("a", [{ jobs: 6 }]),
      candidate("b", [{ jobs: 12 }]),
      candidate("c", [{ jobs: 18 }]),
    ];
    const burst = replayStarts(
      [...measured, candidate("c", [{ jobs: 18 }], { instance: "c-copy" })],
      12,
    );
    for (const [i, size] of [6, 12].entries()) {
      expect(
        ["a", "b", "c"].map((d) => burst.slice(0, size).filter((r) => r === d).length),
      ).toEqual([1, 2, 3].map((x) => x * (i + 1)));
    }
    const fixed = replayStarts(
      [candidate("a", [{ jobs: 6 }, { jobs: 30, fixed: 30 }]), ...measured.slice(1)],
      6,
    );
    expect(fixed).not.toContain("a");
    expect(replayStarts(measured, 0)).toEqual([]);
  });

  it("spends a provider's accounts in reset order without changing its share against another", () => {
    const account = (driver: string, id: string, resetHours: number, meter: Meter | null) => {
      const c = candidate(driver, meter ? [meter] : [], { account: id });
      return { ...c, route: { ...c.route, planResetMs: now + resetHours * hour } };
    };
    // Listed against their reset order.
    const accounts = (meter: Meter | null) => [
      account("many", "late", 150, meter),
      account("many", "early", 36, meter),
      account("many", "middle", 80, meter),
      account("one", "single", 60, meter),
    ];
    const priced = replayStarts(accounts({ jobs: 20 }), 40, (r) => r.entitlement.key!);
    // Each account has 20 turns, so every fourth start belongs to the single one.
    for (let i = 4; i <= 40; i += 4)
      expect(priced.slice(0, i).filter((key) => key === "single")).toHaveLength(i / 4);
    const many = priced.filter((key) => key !== "single");
    expect(many).toEqual([...Array(20).fill("early"), ...Array(10).fill("middle")]);
    // Without readings the providers take turns, and the reset still names the account.
    expect(replayStarts(accounts(null), 6, (r) => r.entitlement.key!)).toEqual([
      "early",
      "single",
      "early",
      "single",
      "early",
      "single",
    ]);
    expect(chooseAutoQuotaRoute(accounts(null), time)).toMatchObject({
      reason: "provider_rotation",
      comparisonFailure: "missing_budget",
    });
  });

  it("compares providers by the room left across all accounts, including one it has used up", () => {
    const first = { ...time, flexibleArrivalsPerHour: null };
    const account = (driver: string, id: string, room: number, resetHours: number) => {
      const c = candidate(driver, [{ jobs: room }], { account: id, known: false });
      return {
        ...c,
        route: {
          ...c.route,
          planResetMs: now + resetHours * hour,
          softDraining: room <= 8,
        },
      };
    };
    const single = account("one", "single", 60, 60);
    const pick = (early: number, middle: number) =>
      chooseAutoQuotaRoute(
        [account("many", "early", early, 36), account("many", "middle", middle, 80), single],
        first,
      )!;
    expect(pick(40, 90)).toMatchObject({
      winner: { entitlement: { key: "early" } },
      reason: "upcoming_reset",
      effectiveResetAtMs: now + 36 * hour,
      comparisonUnavailable: false,
    });
    // An untouched account must not make its provider look full.
    expect(pick(20, 90).winner).toBe(single);
    expect(pick(8, 90).winner).toBe(single);
    expect(pick(8, 91).winner).toBe(single);
    const alone = chooseAutoQuotaRoute(
      [account("many", "early", 8, 36), account("many", "middle", 20, 80)],
      first,
    )!;
    expect(alone.winner.entitlement.key).toBe("middle");
    const later = candidate("many", [{ jobs: 20 }], { account: "later", prospective: 1 });
    const held = { ...later, route: { ...later.route, planResetMs: now + 30 * hour } };
    expect(
      chooseAutoQuotaRoute([held, account("many", "middle", 20, 80)], first)?.winner.entitlement
        .key,
    ).toBe("middle");
  });

  it("counts nothing for an account at a limit, whatever its last reading said", () => {
    const refused = candidate("many", [{ jobs: 20 }], { account: "refused" });
    const routes = [
      { ...refused, route: { ...refused.route, recovery: { kind: "unknown" as const } } },
      candidate("many", [{ jobs: 20 }], { account: "open" }),
      candidate("one", [{ jobs: 20 }]),
    ];
    const starts = replayStarts(routes, 8);
    expect(starts.filter((driver) => driver === "many")).toHaveLength(4);
    expect(chooseAutoQuotaRoute(routes.slice(0, 1), time)).toBeNull();
  });

  it("counts nothing for an account that has moved on to credits", () => {
    const first = { ...time, flexibleArrivalsPerHour: null };
    const room = (driver: string, id: string, jobs: number, credits = false) =>
      candidate(driver, [{ jobs }], { account: id, known: false, credits });
    const single = room("one", "single", 50);
    const pick = (spent: AutoQuotaCandidate) =>
      chooseAutoQuotaRoute([room("many", "fresh", 60), spent, single], first)!.winner;
    const limited = room("many", "spent", 0);
    expect(
      pick({ ...limited, route: { ...limited.route, recovery: { kind: "unknown" as const } } }),
    ).toBe(single);
    // Allowing credits past the plan adds no plan allowance.
    expect(pick(room("many", "spent", 0, true))).toBe(single);
  });

  it("does not let a session refill outrank a week that ends sooner or one nobody has read", () => {
    const day = { ...time, expiryHorizonMs: 24 * hour };
    const account = (driver: string, id: string, sessionMinutes: number, weekHours: number) => {
      const c = candidate(
        driver,
        [
          { jobs: 8, full: 10, resetMinutes: sessionMinutes },
          { jobs: 60, resetMinutes: weekHours * 60 },
        ],
        { account: id },
      );
      return { ...c, route: { ...c.route, planResetMs: now + weekHours * hour } };
    };
    const far = account("many", "far", 60, 5 * 24);
    const pick = (...routes: AutoQuotaCandidate[]) => {
      const { winner, reason, effectiveResetAtMs } = chooseAutoQuotaRoute(routes, day)!;
      return [winner.entitlement.key, reason, effectiveResetAtMs];
    };
    expect(pick(far, account("many", "near", 180, 36))).toEqual([
      "near",
      "upcoming_reset",
      now + 36 * hour,
    ]);
    for (const driver of ["many", "one"])
      expect(pick(far, account(driver, "today", 180, 20))).toEqual([
        "today",
        "upcoming_reset",
        now + 20 * hour,
      ]);
    const idle = candidate("one", [], { account: "idle" });
    const unread = { ...idle, route: { ...idle.route, unreadWeek: true as const } };
    expect(pick(far, unread)).toEqual(["idle", "available_capacity", null]);
    // Between providers a session refill still decides when no week is at stake.
    expect(pick(far, idle)).toEqual(["far", "upcoming_reset", now + hour]);
  });

  it("lets a refill bring its provider work only while the refilling account would do that work", () => {
    const account = (driver: string, id: string, weekHours: number, meters: Meter[]) => {
      const c = candidate(driver, meters, { account: id });
      return { ...c, route: { ...c.route, planResetMs: now + weekHours * hour } };
    };
    const session = { jobs: 8, full: 10, resetMinutes: 60 };
    const far = account("many", "far", 120, [session, { jobs: 60, resetMinutes: 120 * 60 }]);
    const near = account("many", "near", 36, [{ jobs: 40, resetMinutes: 36 * 60 }]);
    const other = account("one", "other", 100, [{ jobs: 100, resetMinutes: 100 * 60 }]);
    const share = (routes: AutoQuotaCandidate[], count: number) =>
      Object.fromEntries(
        Map.groupBy(
          replayStarts(routes, count, (r) => r.entitlement.key!),
          (key) => key,
        )
          .entries()
          .map(([key, starts]) => [key, starts.length]),
      );
    // The week of "near" ends first, so nothing spends the refill of "far".
    expect(share([far, near, other], 30)).toEqual({ near: 10, other: 20 });
    // Alone, or with its own week ending first, "far" spends the refill it brings.
    expect(share([far, other], 8)).toEqual({ far: 8 });
    const last = account("many", "last", 150, [{ jobs: 40, resetMinutes: 150 * 60 }]);
    expect(share([far, last, other], 8)).toEqual({ far: 8 });
    // Its week ends together with that of "near", so it still spends that refill itself.
    const tied = account("many", "tied", 36, [session, { jobs: 40, resetMinutes: 36 * 60 }]);
    expect(share([tied, near, last, other], 30)).toEqual({ tied: 8, near: 6, other: 16 });
  });

  it("gives a reset priority only for what fixed work leaves over in the week", () => {
    const day = { ...time, expiryHorizonMs: 24 * hour };
    const other = candidate("one", [{ jobs: 90 }]);
    const account = (jobs: number, weekHours: number, refill: "renew" | null = "renew") => {
      const c = candidate("many", [
        { jobs: 10, full: 10, resetMinutes: 60, fixed: 0.6, refill },
        { jobs, resetMinutes: weekHours * 60, fixed: 0.6 },
      ]);
      return { ...c, route: { ...c.route, planResetMs: now + weekHours * hour } };
    };
    const pick = (...week: Parameters<typeof account>) =>
      chooseAutoQuotaRoute([account(...week), other], day)!.winner.entitlement.key;
    // Fixed work needs the whole week, so a turn spent on the session refill is taken from it.
    expect(pick(12, 20)).toBe("one");
    expect(pick(24, 40)).toBe("one");
    expect(replayStarts([account(24, 40), other], 5)).toEqual(Array(5).fill("one"));
    // The session refills in an hour, so it need not hold twenty hours of fixed work.
    expect(pick(30, 20)).toBe("many");
    expect(pick(30, 40)).toBe("many");
    expect(pick(30, 20, null)).toBe("one");
  });

  it("explains a choice by the provider passed over, not by another account of the chosen one", () => {
    const day = { ...time, expiryHorizonMs: 24 * hour };
    const account = (driver: string, id: string, weekHours: number, meters: Meter[]) => {
      const c = candidate(driver, meters, { account: id });
      return { ...c, route: { ...c.route, planResetMs: now + weekHours * hour } };
    };
    const week = (jobs: number, hours: number) => ({ jobs, resetMinutes: hours * 60 });
    const far = account("many", "far", 120, [
      { jobs: 8, full: 10, resetMinutes: 60 },
      week(60, 120),
    ]);
    const last = account("many", "last", 150, [week(40, 150)]);
    const other = account("one", "other", 100, [week(30, 100)]);
    const explain = (...routes: AutoQuotaCandidate[]) => {
      const { winner, alternative, reason, effectiveResetAtMs } = chooseAutoQuotaRoute(
        routes,
        day,
      )!;
      return [winner, alternative]
        .map((c) => c?.entitlement.key)
        .concat(reason, `${effectiveResetAtMs}`);
    };
    // The refill decided between providers. A second account of the winner changes nothing.
    const refill = ["far", "other", "upcoming_reset", `${now + hour}`];
    expect(explain(far, other)).toEqual(refill);
    expect(explain(last, far, other)).toEqual(refill);
    // Balance chose the provider, then the week that ends first chose its account.
    const near = account("many", "near", 60, [week(40, 60)]);
    expect(explain(last, near, other)).toEqual([
      "near",
      "other",
      "upcoming_reset",
      `${now + 60 * hour}`,
    ]);
    // Accounts whose weeks end together are balanced, which is no reason to forget the provider.
    const twin = account("many", "twin", 60, [week(50, 60)]);
    expect(explain(near, twin, other).slice(0, 3)).toEqual(["twin", "other", "depletion_balance"]);
    // The provider named is the one that lost to the reason given, not one ruled out before it.
    const paid = candidate("paid", [{ jobs: 90 }], { credits: true });
    expect(explain(paid, far, other)).toEqual(refill);
    // With one provider the account passed over is all there is to name.
    expect(explain(last, near).slice(0, 3)).toEqual(["near", "last", "upcoming_reset"]);
  });

  it("ignores a provider's reset order when it cannot tell what is left or what a turn costs others", () => {
    const account = (
      id: string,
      resetMinutes: number,
      meter: Meter | null,
      facts: Partial<AutoQuotaCandidate["facts"]> = {},
    ) => {
      const c = candidate("many", meter ? [{ ...meter, resetMinutes }] : [], { account: id });
      return {
        ...c,
        route: { ...c.route, planResetMs: now + resetMinutes * min },
        facts: { ...c.facts, ...facts },
      };
    };
    const winner = (...routes: AutoQuotaCandidate[]) =>
      chooseAutoQuotaRoute(routes, time)!.winner.entitlement.key;
    const day = 24 * 60;
    // Work is still running on the unread account, so its balance is anyone's guess.
    const busy = account("busy", 2 * day, null, { knownChargePath: false });
    expect(winner(busy, account("idle", 5 * day, { jobs: 20 }))).toBe("idle");
    // A turn whose effect on accepted work is unknown goes to the account used least recently.
    const unknown = { acceptedContributionsLost: null };
    expect(
      winner(
        account("recent", 2 * day, { jobs: 20 }, { ...unknown, lastEntitlementStart: 2 }),
        account("rested", 5 * day, { jobs: 20 }, { ...unknown, lastEntitlementStart: 1 }),
      ),
    ).toBe("rested");
    // The charge would land after the first reset, so only the second allowance can still be used.
    expect(
      winner(
        account("too-late", 45, { jobs: 20, delay: 50 * min }),
        account("in-time", 55, { jobs: 20 }),
      ),
    ).toBe("in-time");
  });

  it("prefers measured room to unread accounts and respects accepted work and funding", () => {
    const routes = [
      ...Array.from({ length: 5 }, (_, i) => candidate("a", [], { account: "a" + i })),
      candidate("b"),
      candidate("c"),
      candidate("d", [{ jobs: 80 }]),
    ];
    expect(chooseAutoQuotaRoute(routes, time)).toMatchObject({
      winner: routes[7],
      reason: "depletion_balance",
      comparisonUnavailable: false,
    });
    expect(chooseAutoQuotaRoute(routes.slice(0, 7), time)).toMatchObject({
      reason: "provider_rotation",
      comparisonUnavailable: true,
      comparisonFailure: "missing_budget",
    });
    const tied = [candidate("a", [{ jobs: 5 }]), candidate("b", [{ jobs: 5 }])];
    expect(chooseAutoQuotaRoute(tied, time)).toMatchObject({
      reason: "depletion_balance",
      comparisonUnavailable: false,
    });
    const knownLoss = candidate("a", [{ jobs: 4, resetMinutes: 10 }], { accepted: 1 });
    const unknown = {
      ...candidate("b"),
      facts: {
        ...candidate("b").facts,
        acceptedContributionsLost: null,
        prospectiveContributionsLost: null,
      },
    };
    const safe = candidate("c");
    expect(chooseAutoQuotaRoute([knownLoss, unknown, safe], time)).toMatchObject({
      winner: safe,
      reason: "workflow_required",
    });
    expect(chooseAutoQuotaRoute([knownLoss, unknown], time)).toMatchObject({
      winner: knownLoss,
      alternative: unknown,
      comparisonFailure: "accepted_workflow",
      reason: "provider_rotation",
      comparisonUnavailable: true,
    });
    // Tier preference drops the unknown account after it already prevented comparison.
    const third = candidate("c", [{ jobs: 4 }], { accepted: 1 });
    expect(
      chooseAutoQuotaRoute([knownLoss, unknown, third], time, undefined, (r) => ({
        tierDistance: Number(r === unknown),
        version: null,
      })),
    ).toMatchObject({
      comparisonFailure: "accepted_workflow",
      reason: "provider_rotation",
    });
    const owner = candidate("a");
    const independent = candidate("b");
    const reviewer = (choices: AutoQuotaCandidate[]) =>
      chooseAutoQuotaRoute(choices, time, owner.entitlement.driver);
    expect(reviewer([owner, independent])).toMatchObject({
      winner: independent,
      reason: "independent_review",
    });
    expect(reviewer([owner])?.winner).toBe(owner);
    expect(reviewer([owner, candidate("b", [], { credits: true })])?.winner).toBe(owner);
    const actual = replayStarts(routes, 12);
    expect(actual).toEqual(Array(12).fill("d"));
    const paid = candidate("a", [{ jobs: 2, resetMinutes: 2 }], { credits: true });
    expect(chooseAutoQuotaRoute([paid, candidate("b")], time)).toMatchObject({
      reason: "ordinary_allowance",
    });
  });

  it("prefers Astra only within drivers admitted by tier, funding and independent review", () => {
    const exact = candidate("codex", [], { model: "gpt-6.2-sol" });
    const preferred = candidate("codex", [], { model: "gpt-6.3-astra", account: "other" });
    const peer = candidate("peer");
    const distance = (r: AutoQuotaCandidate) => ({
      tierDistance: Number(r === preferred),
      version: null,
    });
    const pick = (routes: AutoQuotaCandidate[]) =>
      chooseAutoQuotaRoute(routes, time, undefined, distance)!.winner;
    expect(pick([exact, preferred])).toBe(preferred);
    expect(pick([peer, preferred])).toBe(peer);
    expect(pick([exact, preferred, peer])).toBe(preferred);
    expect(chooseAutoQuotaRoute([preferred, peer], time, driverOf(preferred))?.winner).toBe(peer);
    const paid = candidate("codex", [], { model: "gpt-6.3-astra", credits: true });
    expect(pick([exact, paid])).toBe(exact);
  });

  it("keeps a funded fallback when Astra is draining, unread, signed out or needed for a workflow", () => {
    const older = candidate("codex", [{ jobs: 30 }], { model: "gpt-6.2-astra" });
    const model = "gpt-6.3-astra";
    const available = candidate("codex", [{ jobs: 30 }], { model });
    const pick = (other: AutoQuotaCandidate) =>
      chooseAutoQuotaRoute([other, older], time, undefined, undefined, "same-request")!.winner;
    expect(pick(available)).toBe(available);
    expect(pick(candidate("codex", [{ jobs: 0 }], { model }))).toBe(older);
    expect(pick(candidate("codex", [], { model }))).toBe(older);
    expect(pick({ ...available, facts: { ...available.facts, needsSignIn: true } })).toBe(older);
    expect(pick(candidate("codex", [{ jobs: 30 }], { model, accepted: 1 }))).toBe(older);
    expect(pick(candidate("codex", [{ jobs: 30 }], { model, prospective: 1 }))).toBe(older);
    const uncertain = (route: AutoQuotaCandidate) => ({
      ...route,
      facts: { ...route.facts, acceptedContributionsLost: null },
    });
    const safe = uncertain(older);
    expect(
      chooseAutoQuotaRoute([uncertain(candidate("codex", [], { model })), safe], time)?.winner,
    ).toBe(safe);
  });
});

describe("observed allowance calibration", () => {
  const read = (i: number, pct: number) => ({
    definitionKey: "ordinary",
    atMs: now + (i - 4) * 10 * min,
    resetAtMs: now + hour,
    usedPercent: pct,
  });
  const turns = [0, 1, 2].map((i) => ({
    id: "turn-" + i,
    series: "alpha",
    flexible: true,
    startedAtMs: read(i, 0).atMs + min,
    endedAtMs: read(i + 1, 0).atMs - min,
  }));
  const base = {
    definitionKey: "ordinary",
    series: "alpha",
    samples: [read(0, 2), read(1, 7), read(2, 12), read(3, 17), read(4, 27)],
    turns: [...turns, turns[0]!],
    coveredSinceMs: now - hour,
    nowMs: now,
  };
  const intervals = autoQuotaChargeIntervals(base);
  it("prices only distinct comparable starts within a meter epoch and separates outside burn", () => {
    expect(estimateAutoQuotaConsumption("alpha", intervals, now - hour, now)).toMatchObject({
      percentPerTurn: 5,
      intervals: 3,
      fixedTurnsPerHour: 3,
      chargeDelayMs: 9 * min,
    });
    const mixed = autoQuotaChargeIntervals({
      ...base,
      turns: [...turns, { ...turns[1]!, id: "foreign", series: "beta" }],
    });
    expect(estimateAutoQuotaConsumption("alpha", mixed, now - hour, now)).toBeNull();
    expect(estimateAutoQuotaConsumption("beta", intervals, now - hour, now)).toBeNull();
    expect(estimateAutoQuotaConsumption("alpha", intervals, now - hour, now - 15 * min)).toBeNull();
    const noDebit = intervals.map((r) => ({
      ...r,
      after: { ...r.after, usedPercent: r.before.usedPercent },
    }));
    expect(estimateAutoQuotaConsumption("alpha", noDebit, now - hour, now)).toBeNull();
    const crossed = intervals.map((r) => ({
      ...r,
      after: { ...r.after, resetAtMs: now + 2 * hour },
    }));
    expect(estimateAutoQuotaConsumption("alpha", crossed, now - hour, now)).toBeNull();
  });
  it("learns only the replenishment actually witnessed over independent quiet reset boundaries", () => {
    const boundary = (i: number, used: number): AutoQuotaInterval => ({
      ...intervals[0]!,
      flexibleTurns: 0,
      earliestStartMs: null,
      before: { atMs: i * hour - min, resetAtMs: i * hour, usedPercent: used },
      after: { atMs: i * hour + min, resetAtMs: (i + 1) * hour, usedPercent: 0 },
    });
    const quiet = [boundary(2, 20), boundary(3, 35)];
    expect(observedAutoQuotaRefill("alpha", quiet, 0, now)).toBe(20);
    expect(observedAutoQuotaRefill("alpha", [quiet[0]!, quiet[0]!], 0, now)).toBeNull();
  });
});

describe("quota policy replay", () => {
  it("compares one flexible request before a required two-round panel and reports only the outcomes supplied for its policy", () => {
    const seat = candidate("a", [{ jobs: 2 }], { accepted: 1 });
    const peer = candidate("b", [{ jobs: 2 }], { accepted: 1 });
    const spare = candidate("c", [{ jobs: 4 }]);
    const candidates = [seat, peer, spare];
    const snapshot = { requestId: "flex", time, candidates, legacySelection: seat.route.selection };
    const comparisons = replayAutoQuotaChoices([snapshot, snapshot]);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]).toMatchObject({
      legacy: seat.route.selection,
      rotation: seat.route.selection,
      proposed: spare.route.selection,
      reason: "workflow_required",
    });
    const decision = comparisons[0]!;
    const simulate = (choice: typeof decision.proposed): AutoQuotaOutcome => {
      const jobs = new Map([
        ["a", 2],
        ["b", 2],
        ["c", 4],
      ]);
      if (choice) jobs.set(choice.instanceId, jobs.get(choice.instanceId)! - 1);
      let completedRounds = 0;
      for (let round = 0; round < 2; round++) {
        if (["a", "b"].some((id) => jobs.get(id)! < 1)) break;
        for (const id of ["a", "b"]) jobs.set(id, jobs.get(id)! - 1);
        completedRounds++;
      }
      return {
        requestId: "requested-panel",
        completed: completedRounds === 2,
        calibrationKnown: true,
        quotaStopped: false,
        avoidableUnavailability: completedRounds < 2,
        usefulDemandBeforeExpiry: null,
        qualityAccepted: null,
        paidUsd: null,
        latencyMs: null,
        panel: { requestedRounds: 2, completedRounds, started: completedRounds > 0 },
      };
    };
    const counts = [decision.legacy, decision.rotation, decision.proposed].map((pick) => {
      const simulated = simulate(pick);
      return summarizeAutoQuotaOutcomes([simulated, simulated]);
    });
    expect(
      counts.map((count) => [
        count.panels.full,
        count.panels.partial,
        count.panels.completedRounds,
      ]),
    ).toEqual([
      [0, 1, 1],
      [0, 1, 1],
      [1, 0, 2],
    ]);
    expect(counts[2]).toMatchObject({
      requested: 1,
      qualityAccepted: { known: 0 },
      paid: { usd: null, known: 0 },
      latency: { p95Ms: null, known: 0 },
    });
    expect(compareAutoQuotaChoices([], time, null)).toEqual({
      proposed: null,
      reason: null,
      rotation: null,
      legacy: null,
    });
  });
});
