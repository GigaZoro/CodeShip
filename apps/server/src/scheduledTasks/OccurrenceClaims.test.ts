import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskClaimPolicy } from "@t3tools/contracts/scheduledTask";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scheduler from "effect/Scheduler";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ClaimVoterFile from "./ClaimVoterFile.ts";
import { policyRoster } from "./claimQuorum.ts";
import * as OccurrenceClaims from "./OccurrenceClaims.ts";
import type { PeerClaimResult, SharedTaskPeerCheck } from "./SharedTaskPeerCheck.ts";

const SERVER_1 = EnvironmentId.make("server-1");
const SERVER_2 = EnvironmentId.make("server-2");
const MAC = EnvironmentId.make("mac");
const LAPTOP = EnvironmentId.make("laptop");
const PC = EnvironmentId.make("pc");
const TASK = ScheduledTaskId.make("scheduled-task:critical");
const START = Date.parse("2027-01-04T00:00:00.000Z");
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const slotAt = (minute: number) => iso(START + minute * MINUTE_MS);

type Claims = Effect.Success<ReturnType<typeof OccurrenceClaims.make>>;
type AskPeers = SharedTaskPeerCheck["Service"]["claim"];
type PeerRequest = Parameters<AskPeers>[0];

interface Machine {
  readonly id: EnvironmentId;
  readonly sql: SqlClient.SqlClient;
  readonly file: ClaimVoterFile.ClaimVoterFile["Service"];
  claims: Claims;
}

/** What a request from one machine to another does. */
type Link =
  | "up"
  | "down"
  /** It arrives, and the answer does not. */
  | "lost"
  /** The sender gives up on it before it arrives. */
  | "late";

interface Message {
  readonly to: EnvironmentId;
  readonly request: PeerRequest;
  readonly answer: Deferred.Deferred<PeerClaimResult>;
}

const makeFleet = Effect.fnUntraced(function* (ids: ReadonlyArray<EnvironmentId>) {
  const machines = new Map<EnvironmentId, Machine>();
  const network: {
    send: (from: EnvironmentId, to: EnvironmentId, request: PeerRequest) => Message;
  } = { send: () => expect.unreachable("no machine is asked yet") };
  const machine = (id: EnvironmentId) => machines.get(id)!;
  const askPeers =
    (from: EnvironmentId): AskPeers =>
    (request) =>
      Effect.suspend(() =>
        Effect.forEach(
          request.peers.map((to) => network.send(from, to, request)),
          (message) => Deferred.await(message.answer),
        ),
      ).pipe(
        Effect.map((answers) => ({
          answered: answers.flatMap((answer) => answer.answered),
          unchecked: answers.flatMap((answer) => answer.unchecked),
        })),
      );
  const build = (id: EnvironmentId, sql: SqlClient.SqlClient, file: Machine["file"]) =>
    OccurrenceClaims.make({ here: id, askPeers: askPeers(id) }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(ClaimVoterFile.ClaimVoterFile, file),
    );
  for (const id of ids) {
    const database = yield* Layer.build(Layer.fresh(SqlitePersistence.layerMemory));
    const sql = Context.get(database, SqlClient.SqlClient);
    const file = ClaimVoterFile.makeMemory();
    machines.set(id, { id, sql, file, claims: yield* build(id, sql, file) });
  }
  const restart = Effect.fnUntraced(function* (id: EnvironmentId) {
    const { sql, file } = machine(id);
    machine(id).claims = yield* build(id, sql, file);
  });
  const incarnationOf = (id: EnvironmentId) =>
    Effect.map(machine(id).file.read, (record) => record!.incarnation);
  /** What a request does on the machine it reaches, and its answer. */
  const arrive = (from: EnvironmentId, to: EnvironmentId, request: PeerRequest) =>
    Effect.suspend(() => machine(to).claims.claim({ ...request, by: from })).pipe(
      Effect.match({
        onSuccess: (answer): PeerClaimResult => ({
          answered: [{ environmentId: to, ...answer }],
          unchecked: [],
        }),
        onFailure: (error) => unanswered(to, error.message),
      }),
    );
  return { machine, network, restart, incarnationOf, arrive };
});
type Fleet = Effect.Success<ReturnType<typeof makeFleet>>;

const unanswered = (to: EnvironmentId, reason = "It did not answer."): PeerClaimResult => ({
  answered: [],
  unchecked: [{ environmentId: to, reason }],
});

const planOf = (policy: ScheduledTaskClaimPolicy, here: EnvironmentId) => {
  const roster = policyRoster(policy, []);
  const index = roster.order.indexOf(here);
  return { ...roster, policy, rank: index === -1 ? roster.order.length : index };
};

const admit = Effect.fnUntraced(function* (
  fleet: Fleet,
  input: {
    readonly voters: ReadonlyArray<EnvironmentId>;
    readonly runners: ReadonlyArray<EnvironmentId>;
    readonly at?: string;
    readonly to?: ReadonlyArray<EnvironmentId>;
  },
) {
  const policy: ScheduledTaskClaimPolicy = {
    taskId: TASK,
    voters: yield* Effect.forEach(input.voters, (environmentId) =>
      Effect.map(fleet.incarnationOf(environmentId), (incarnation) => ({
        environmentId,
        incarnation,
      })),
    ),
    runners: input.runners,
    revision: { at: input.at ?? iso(START), environmentId: SERVER_1 },
  };
  for (const id of input.to ?? new Set([...input.voters, ...input.runners])) {
    yield* fleet.machine(id).claims.applyPolicy(policy);
  }
  return policy;
});

/**
 * A machine: its next step, which is its own claim, then each of its requests, then its next round.
 * "late": the oldest request that its sender gave up on arrives.
 */
type Step = EnvironmentId | "late" | { readonly restarts: EnvironmentId };

interface Scenario {
  readonly link: (from: EnvironmentId, to: EnvironmentId) => Link;
  readonly steps: ReadonlyArray<Step>;
  /** A machine whose next step comes once it won lets the others have it: its run never started. */
  readonly offers?: boolean;
}

interface Round {
  readonly waiting: Array<Message>;
  /** Open while a request waits to be delivered, and once the round ended. */
  readonly settled: Latch.Latch;
  fiber?: Fiber.Fiber<unknown, unknown>;
  ended?: { readonly holder: EnvironmentId | null };
}

/** Plays one occurrence the way the scheduler would, and returns every machine that may run it. */
const play = Effect.fnUntraced(function* (
  fleet: Fleet,
  policy: ScheduledTaskClaimPolicy,
  occurrence: string,
  { link, steps, offers }: Scenario,
) {
  const rounds = new Map<EnvironmentId, Round>();
  const winners: Array<EnvironmentId> = [];
  const late: Array<Effect.Effect<unknown>> = [];

  fleet.network.send = (from, to, request) => {
    const message = { to, request, answer: Deferred.makeUnsafe<PeerClaimResult>() };
    // A cut link fails at once: the request reaches nobody, so it is no step of its own.
    if (link(from, to) === "down")
      Deferred.doneUnsafe(message.answer, Effect.succeed(unanswered(to)));
    else {
      const round = rounds.get(from)!;
      round.waiting.push(message);
      round.settled.openUnsafe();
    }
    return message;
  };
  const begin = Effect.fnUntraced(function* (
    runner: EnvironmentId,
    replaces: EnvironmentId | null,
  ) {
    const round: Round = { waiting: [], settled: Latch.makeUnsafe() };
    rounds.set(runner, round);
    const { claims, sql } = fleet.machine(runner);
    round.fiber = yield* claims.claimRound(TASK, occurrence, planOf(policy, runner), replaces).pipe(
      Effect.tap(({ holder }) =>
        holder === null
          ? // The scheduler's record that it gave the occurrence up.
            sql`
                INSERT OR REPLACE INTO scheduled_task_runs
                  (run_id, task_id, trigger, scheduled_for, started_at, outcome, skip_reason)
                VALUES ('skipped', ${TASK}, 'scheduled', ${occurrence}, ${occurrence}, 'skipped',
                  'unconfirmed')
              `
          : Effect.void,
      ),
      Effect.tap(({ holder }) =>
        Effect.sync(() => {
          if (holder === runner) winners.push(runner);
          round.ended = { holder };
          round.settled.openUnsafe();
        }),
      ),
      Effect.orDie,
      Effect.forkChild,
    );
    yield* round.settled.await;
  });
  const deliver = Effect.fnUntraced(function* (from: EnvironmentId, round: Round) {
    const message = round.waiting.shift();
    if (message === undefined) return;
    if (round.waiting.length === 0) round.settled.closeUnsafe();
    const { to, request, answer } = message;
    const arrives = fleet.arrive(from, to, request);
    const kind = link(from, to);
    if (kind === "late") late.push(arrives);
    const answered = kind === "up" || kind === "lost" ? yield* arrives : unanswered(to);
    yield* Deferred.succeed(answer, kind === "up" ? answered : unanswered(to));
    yield* round.settled.await;
  });
  const finish = Effect.fnUntraced(function* (runner: EnvironmentId) {
    const round = rounds.get(runner)!;
    while (round.ended === undefined) yield* deliver(runner, round);
  });

  /** What the scheduler does next with an occurrence that no chat of this machine has begun. */
  const proceed = Effect.fnUntraced(function* (runner: EnvironmentId) {
    const round = rounds.get(runner);
    if (round !== undefined && round.ended === undefined) return yield* deliver(runner, round);
    if (!winners.includes(runner)) {
      const holder = round?.ended?.holder;
      return holder === null ? undefined : yield* begin(runner, holder ?? null);
    }
    // Two winners stay, to be found at the end.
    if (offers !== true || winners.length > 1) return;
    yield* fleet.machine(runner).claims.offer(TASK, occurrence, yield* DateTime.now);
    winners.length = 0;
    rounds.delete(runner);
  });
  /** A restarted scheduler forgets whom it watched and claims as if nobody had it. */
  const forget = Effect.fnUntraced(function* (runner: EnvironmentId) {
    const round = rounds.get(runner);
    if (round === undefined || round.ended?.holder === null || winners.includes(runner)) return;
    if (round.ended === undefined) yield* Fiber.interrupt(round.fiber!);
    rounds.delete(runner);
  });

  for (const step of steps) {
    if (step === "late") yield* late.shift() ?? Effect.void;
    else if (typeof step === "string") yield* proceed(step);
    else {
      yield* forget(step.restarts);
      yield* fleet.restart(step.restarts);
    }
  }
  const contenders = policy.runners.filter((runner) => steps.includes(runner));
  for (const runner of contenders) {
    if (!rounds.has(runner) && !winners.includes(runner)) yield* begin(runner, null);
    yield* finish(runner);
  }
  // Each asks again, and takes over from the machine it watches once that one agrees.
  for (const _again of [1, 2, 3]) {
    for (const runner of contenders) {
      const holder = rounds.get(runner)?.ended?.holder ?? null;
      if (holder === null || winners.includes(runner)) continue;
      yield* begin(runner, holder);
      yield* finish(runner);
    }
  }
  for (const arrives of late.splice(0)) yield* arrives;
  for (const runner of contenders) {
    yield* forget(runner);
    if (rounds.has(runner)) continue;
    yield* begin(runner, null);
    yield* finish(runner);
  }
  for (const arrives of late.splice(0)) yield* arrives;
  for (const id of contenders) yield* fleet.machine(id).sql`DELETE FROM scheduled_task_runs`;
  return winners;
});

/** Every order of `of` copies of each machine's steps. */
const interleavings = (left: ReadonlyArray<EnvironmentId>): ReadonlyArray<Array<Step>> =>
  left.length === 0
    ? [[]]
    : [...new Set(left)].flatMap((first) => {
        const rest = [...left];
        rest.splice(rest.indexOf(first), 1);
        return interleavings(rest).map((order) => [first, ...order]);
      });

const combinations = <A>(values: ReadonlyArray<A>, length: number): ReadonlyArray<Array<A>> =>
  length === 0
    ? [[]]
    : combinations(values, length - 1).flatMap((rest) => values.map((value) => [...rest, value]));

const PAIRS = [
  [SERVER_1, SERVER_2],
  [SERVER_1, MAC],
  [SERVER_2, SERVER_1],
  [SERVER_2, MAC],
] as const;
const linksOf =
  (kinds: ReadonlyArray<Link>): Scenario["link"] =>
  (from, to) =>
    kinds[PAIRS.findIndex((pair) => pair[0] === from && pair[1] === to)] ?? "down";
/** The orders in which both servers' own claims and then that many requests of each can happen. */
const ordersOf = ([first, second]: readonly [number, number]) =>
  interleavings([
    ...Array.from({ length: 1 + first }, () => SERVER_1),
    ...Array.from({ length: 1 + second }, () => SERVER_2),
  ]);

const test = it.layer(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto));

test("two of three fixed voters decide an occurrence", (it) => {
  const fixture = Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const fleet = yield* makeFleet([SERVER_1, SERVER_2, MAC]);
    const policy = yield* admit(fleet, {
      voters: [SERVER_1, SERVER_2, MAC],
      runners: [SERVER_1, SERVER_2],
    });
    return { fleet, policy };
  });

  it.effect("never lets two servers run it, whatever is lost or late and in whatever order", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const wrong: Array<unknown> = [];
      let minute = 0;
      // Nothing tells a cut link from a late one before the late request arrives.
      for (const kinds of combinations<Link>(["up", "lost", "late"], PAIRS.length)) {
        for (const steps of ordersOf([2, 2])) {
          minute += 1;
          const winners = yield* play(fleet, policy, slotAt(minute), {
            link: linksOf(kinds),
            steps,
          });
          if (winners.length > 1) wrong.push({ kinds, steps, winners });
        }
      }
      expect(wrong).toEqual([]);
    }),
  );

  it.effect(
    "lets exactly one server run it while either reaches a voter, whoever restarts at any step",
    () =>
      Effect.gen(function* () {
        const { fleet, policy } = yield* fixture;
        const wrong: Array<unknown> = [];
        let minute = 0;
        for (const kinds of combinations<Link>(["up", "down"], PAIRS.length)) {
          const working = (from: EnvironmentId) =>
            PAIRS.filter((pair, index) => pair[0] === from && kinds[index] === "up").length;
          const silent = working(SERVER_1) + working(SERVER_2) === 0;
          for (const steps of ordersOf([working(SERVER_1), working(SERVER_2)])) {
            const restarted = [...steps.keys()]
              .slice(1)
              .flatMap((before) =>
                [SERVER_1, SERVER_2, MAC].map((machine) =>
                  steps.toSpliced(before, 0, { restarts: machine }),
                ),
              );
            for (const scenario of [steps, ...restarted]) {
              minute += 1;
              const winners = yield* play(fleet, policy, slotAt(minute), {
                link: linksOf(kinds),
                steps: scenario,
              });
              if (winners.length !== (silent ? 0 : 1)) {
                wrong.push({ kinds, steps: scenario, winners });
              }
            }
          }
        }
        expect(wrong).toEqual([]);
      }),
  );

  it.effect("never lets two machines run it when one of them has no vote", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const fleet = yield* makeFleet([SERVER_1, SERVER_2, MAC, LAPTOP]);
      const voters = [SERVER_1, SERVER_2, MAC];
      const runners = [SERVER_1, SERVER_2, LAPTOP];
      const moves = [...runners, "late" as const];
      const policy = yield* admit(fleet, { voters, runners });
      const wrong: Array<unknown> = [];
      // Too many cases to play them all: the same ones of them every time.
      let seed = 1;
      const pick = <A>(values: ReadonlyArray<A>) => {
        seed = (seed * 48_271) % 2_147_483_647;
        return values[seed % values.length]!;
      };
      for (let minute = 1; minute <= 600; minute += 1) {
        const kinds = new Map<string, Link>();
        for (const from of runners) {
          for (const to of [SERVER_1, SERVER_2, MAC, LAPTOP]) {
            kinds.set(`${from} ${to}`, pick<Link>(["up", "up", "down", "lost", "late"]));
          }
        }
        const steps = Array.from({ length: 24 }, () =>
          pick<Step>([...moves, ...moves, ...moves, { restarts: pick(voters) }]),
        );
        const winners = yield* play(fleet, policy, slotAt(minute), {
          link: (from, to) => kinds.get(`${from} ${to}`)!,
          steps,
          offers: true,
        });
        if (winners.length > 1) wrong.push({ minute, kinds: [...kinds], steps, winners });
      }
      expect(wrong).toEqual([]);
    }),
  );
});

/** Puts a machine's database back to how it was; its file, which is not part of it, stays. */
const restorable = Effect.fnUntraced(function* (fleet: Fleet, id: EnvironmentId) {
  const { sql } = fleet.machine(id);
  const claims = yield* sql<Record<string, string>>`SELECT * FROM scheduled_task_occurrence_claims`;
  const [voter] = yield* sql<Record<string, string>>`SELECT * FROM scheduled_task_claim_voter`;
  return Effect.gen(function* () {
    yield* sql`DELETE FROM scheduled_task_occurrence_claims`;
    if (Arr.isReadonlyArrayNonEmpty(claims)) {
      yield* sql`INSERT INTO scheduled_task_occurrence_claims ${sql.insert(claims)}`;
    }
    yield* sql`DELETE FROM scheduled_task_claim_voter`;
    yield* sql`INSERT INTO scheduled_task_claim_voter ${sql.insert(voter!)}`;
    yield* fleet.restart(id);
  });
});

test("claims under a policy", (it) => {
  const voters = [SERVER_1, SERVER_2, MAC];
  const servers = [SERVER_1, SERVER_2];
  const fixture = Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const fleet = yield* makeFleet([...voters, LAPTOP, PC]);
    const policy = yield* admit(fleet, { voters, runners: servers, to: [...voters, LAPTOP, PC] });
    return { fleet, policy };
  });
  const claimFor = (
    fleet: Fleet,
    policy: ScheduledTaskClaimPolicy,
    by: EnvironmentId,
    at: EnvironmentId,
    occurrence: string,
  ) =>
    fleet.machine(at).claims.claim({
      taskId: TASK,
      occurrence,
      holder: by,
      replaces: null,
      by,
      policyRevision: policy.revision,
    });
  /** One server's round while only some links work. */
  const run = (
    fleet: Fleet,
    policy: ScheduledTaskClaimPolicy,
    runner: EnvironmentId,
    occurrence: string,
    reaches: ReadonlyArray<EnvironmentId>,
  ) =>
    play(fleet, policy, occurrence, {
      steps: [runner],
      link: (_from, to) => (reaches.includes(to) ? "up" : "down"),
    });

  it.effect("a voter whose database went back in time does not vote again until it is named", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const restoreMac = yield* restorable(fleet, MAC);
      expect(yield* run(fleet, policy, SERVER_1, slotAt(1), [MAC])).toEqual([SERVER_1]);
      yield* restoreMac;

      // It no longer knows that it voted for server 1.
      expect(yield* run(fleet, policy, SERVER_2, slotAt(1), [MAC])).toEqual([]);
      expect(yield* run(fleet, policy, SERVER_2, slotAt(2), [MAC])).toEqual([]);
      expect(yield* run(fleet, policy, SERVER_2, slotAt(3), [SERVER_1])).toEqual([SERVER_2]);

      const named = yield* admit(fleet, { voters, runners: servers, at: slotAt(4) });
      expect(yield* run(fleet, named, SERVER_2, slotAt(5), [MAC])).toEqual([SERVER_2]);
    }),
  );

  it.effect("a server whose database went back in time does not run an old occurrence again", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const restore = yield* restorable(fleet, SERVER_1);
      expect(yield* run(fleet, policy, SERVER_1, slotAt(1), [SERVER_2, MAC])).toEqual([SERVER_1]);
      yield* TestClock.setTime(START + 2 * MINUTE_MS);
      yield* restore;

      // The others still name it, so nothing but its own records can tell it that it ran.
      expect(yield* run(fleet, policy, SERVER_1, slotAt(1), [SERVER_2, MAC])).toEqual([]);
      expect(yield* run(fleet, policy, SERVER_1, slotAt(3), [SERVER_2, MAC])).toEqual([SERVER_1]);
    }),
  );

  it.effect("a hand-over that arrives late does not move a vote given since", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const fleet = yield* makeFleet([...voters, LAPTOP]);
      const policy = yield* admit(fleet, { voters, runners: [SERVER_1, LAPTOP] });
      const first = yield* claimFor(fleet, policy, LAPTOP, MAC, slotAt(1));
      const handOver = {
        taskId: TASK,
        occurrence: slotAt(1),
        holder: SERVER_1,
        replaces: LAPTOP,
        by: LAPTOP,
        policyRevision: policy.revision,
        grant: first.vote?.grant,
      };
      // The laptop asks again and wins with the same vote before its hand-over arrives.
      const second = yield* claimFor(fleet, policy, LAPTOP, MAC, slotAt(1));
      expect(yield* fleet.machine(MAC).claims.claim(handOver)).toEqual({ holder: LAPTOP });
      expect(
        yield* fleet.machine(MAC).claims.claim({ ...handOver, grant: second.vote?.grant }),
      ).toMatchObject({ holder: SERVER_1 });
    }),
  );

  it.effect("only the named runners may hold an occurrence, claimed or handed over", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      for (const other of [MAC, LAPTOP, PC]) {
        // It has the policy and reaches everyone, and still gets no vote, its own included.
        expect(yield* run(fleet, policy, other, slotAt(1), voters)).toEqual([]);
        expect(
          (yield* Effect.flip(claimFor(fleet, policy, other, SERVER_2, slotAt(1)))).message,
        ).toContain("does not let that machine run it");
      }
      const held = yield* claimFor(fleet, policy, SERVER_1, SERVER_2, slotAt(1));
      const handed = fleet.machine(SERVER_2).claims.claim({
        taskId: TASK,
        occurrence: slotAt(1),
        holder: PC,
        replaces: SERVER_1,
        by: SERVER_1,
        policyRevision: policy.revision,
        grant: held.vote?.grant,
      });
      expect((yield* Effect.flip(handed)).message).toContain("does not let that machine run it");
    }),
  );

  it.effect("a machine that may no longer run it cannot hand on what it held", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const held = yield* claimFor(fleet, policy, SERVER_2, MAC, slotAt(1));
      const without = yield* admit(fleet, { voters, runners: [SERVER_1], at: slotAt(1) });
      const handed = fleet.machine(MAC).claims.claim({
        taskId: TASK,
        occurrence: slotAt(1),
        holder: SERVER_1,
        replaces: SERVER_2,
        by: SERVER_2,
        policyRevision: without.revision,
        grant: held.vote?.grant,
      });
      expect((yield* Effect.flip(handed)).message).toContain("does not let that machine run it");
    }),
  );

  it.effect("a server that reached nobody leaves its own vote to the other", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      expect(yield* run(fleet, policy, SERVER_1, slotAt(1), [])).toEqual([]);
      expect(yield* claimFor(fleet, policy, SERVER_2, SERVER_1, slotAt(1))).toMatchObject({
        holder: SERVER_2,
      });
    }),
  );

  it.effect("answers only a claim that names the policy it follows", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const { claims } = fleet.machine(MAC);
      const claim = {
        taskId: TASK,
        occurrence: slotAt(1),
        holder: SERVER_1,
        replaces: null,
        by: SERVER_1,
      };
      expect((yield* Effect.flip(claims.claim(claim))).message).toContain("must name");
      const other = { at: slotAt(1), environmentId: SERVER_1 };
      const named = { ...claim, policyRevision: other };
      expect((yield* Effect.flip(claims.claim(named))).message).toContain("another revision");
      const uncovered = { ...named, taskId: ScheduledTaskId.make("scheduled-task:other") };
      expect((yield* Effect.flip(claims.claim(uncovered))).message).toContain("no claim policy");

      // An older revision changes nothing, and a newer one replaces it.
      expect(yield* claims.applyPolicy({ ...policy, runners: [PC] })).toBe(false);
      expect(yield* claims.applyPolicy({ ...policy, revision: other })).toBe(true);
      expect(yield* claims.claim(named)).toMatchObject({
        holder: SERVER_1,
        vote: { policyRevision: other },
      });
    }),
  );

  it.effect("keeps today's claims for a task without a policy", () =>
    Effect.gen(function* () {
      const { fleet } = yield* fixture;
      const claim = {
        taskId: ScheduledTaskId.make("scheduled-task:other"),
        occurrence: slotAt(-DAY_MS / MINUTE_MS),
        holder: PC,
        replaces: null,
        by: PC,
      };
      const { claims } = fleet.machine(MAC);
      expect(yield* claims.claim(claim)).toEqual({ holder: PC });
      expect(yield* claims.claim({ ...claim, holder: SERVER_1, by: SERVER_1 })).toEqual({
        holder: PC,
      });
      expect(yield* claims.claim({ ...claim, holder: SERVER_1, replaces: PC, by: PC })).toEqual({
        holder: SERVER_1,
      });
    }),
  );

  it.effect("refuses an occurrence once its record may be gone", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      expect(yield* run(fleet, policy, SERVER_1, slotAt(1), [MAC])).toEqual([SERVER_1]);
      yield* TestClock.setTime(START + 31 * DAY_MS);
      const tooOld = Effect.flip(claimFor(fleet, policy, SERVER_2, MAC, slotAt(1)));
      expect((yield* tooOld).message).toContain("too old");
      // Nor when the clock is then put back.
      yield* TestClock.setTime(START + 2 * MINUTE_MS);
      expect((yield* tooOld).message).toContain("too old");
    }),
  );

  it.effect("names a wall-clock occurrence alike in every time zone", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const morning = "2027-01-06T09:00";
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      vi.stubEnv("TZ", "Europe/Kyiv");
      expect(yield* claimFor(fleet, policy, SERVER_1, MAC, morning)).toMatchObject({
        holder: SERVER_1,
      });
      vi.stubEnv("TZ", "America/New_York");
      expect(yield* claimFor(fleet, policy, SERVER_2, MAC, morning)).toEqual({ holder: SERVER_1 });
    }),
  );

  it.effect("gives no vote it cannot count outside its database", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const full = PlatformError.systemError({
        _tag: "WriteZero",
        module: "FileSystem",
        method: "writeFile",
        description: "No space left on the disk.",
      });
      const { file } = fleet.machine(MAC);
      const write = vi.spyOn(file, "write").mockReturnValue(Effect.fail(full));
      expect(yield* run(fleet, policy, SERVER_1, slotAt(1), [MAC])).toEqual([]);
      write.mockRestore();
      expect(yield* run(fleet, policy, SERVER_1, slotAt(2), [MAC])).toEqual([SERVER_1]);
    }),
  );

  it.effect("syncs each vote to the disk, and nothing else", () =>
    Effect.gen(function* () {
      const { fleet, policy } = yield* fixture;
      const { sql, claims } = fleet.machine(MAC);
      yield* sql`PRAGMA synchronous = NORMAL`;
      yield* sql`CREATE TEMP TABLE synced (synchronous INTEGER, fullfsync INTEGER)`;
      yield* sql`
        CREATE TEMP TRIGGER vote_synced AFTER INSERT ON main.scheduled_task_occurrence_claims BEGIN
          INSERT INTO synced SELECT * FROM pragma_synchronous, pragma_fullfsync;
        END
      `;
      // Policies arrive at the same moments, and sync the database as well.
      const minutes = Array.from({ length: 10 }, (_, index) => index + 1);
      yield* Effect.all(
        [
          Effect.forEach(minutes, (minute) =>
            claims.applyPolicy({
              ...policy,
              taskId: ScheduledTaskId.make(`scheduled-task:${minute}`),
            }),
          ),
          Effect.forEach(minutes, (minute) =>
            claimFor(fleet, policy, SERVER_1, MAC, slotAt(minute)),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));
      expect(yield* sql`SELECT * FROM synced`).toEqual(
        minutes.map(() => ({ synchronous: 2, fullfsync: 1 })),
      );
      expect(yield* sql`PRAGMA synchronous`).toEqual([{ synchronous: 1 }]);
      expect(yield* sql`PRAGMA fullfsync`).toEqual([{ fullfsync: 0 }]);
    }),
  );
});
