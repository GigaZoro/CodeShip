// @test-input ../provider/CodexEffortRefusal.ts
// @test-input ../../../../packages/shared/src/redaction.ts
// @test-input ./receipts.ts
import { describe, expect, it } from "vite-plus/test";
import { resolveFailureCause, type FailureCauseKey } from "./causeKey.ts";
import {
  corpusFailure,
  distinctPairs,
  equivalentPairs,
  goldenKeys,
  historicalCounts,
  type CorpusCase,
} from "./failureCorpus.fixtures.ts";
import { exportFailure, type LocalFailure } from "./failureExport.ts";

const cases = Object.keys(goldenKeys) as CorpusCase[];

function shuffled<A>(values: readonly A[], seed: number): A[] {
  const shuffled = values.slice();
  for (let index = shuffled.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    const swap = seed % (index + 1);
    [shuffled[index], shuffled[swap]] = [shuffled[swap]!, shuffled[index]!];
  }
  return shuffled;
}

describe("failure corpus", () => {
  it("replays fpv1 under three arrival orders on two machines", () => {
    const historical = (Object.entries(historicalCounts) as [CorpusCase, number][]).flatMap(
      ([id, count]) => Array.from({ length: count }, () => id),
    );
    expect(historical).toHaveLength(150);
    // Every synthetic boundary case gets a turn, even as the historical sample grows.
    const replay = [...historical, ...cases];
    expect(replay.length).toBeGreaterThanOrEqual(200);
    for (const seed of [13, 61, 907]) {
      for (const machine of ["replica-a", "replica-b"]) {
        for (const id of shuffled(replay, seed)) {
          expect(exportFailure({ ...corpusFailure(id), machine })?.causeKey, id).toBe(
            goldenKeys[id],
          );
        }
      }
    }
  });

  it("groups the fifty labelled pairs with zero misses and zero false merges", () => {
    const keys = new Map(cases.map((id) => [id, exportFailure(corpusFailure(id))?.causeKey]));
    for (const [left, right] of equivalentPairs) {
      expect(keys.get(left), `${left} / ${right}`).toBe(keys.get(right));
    }
    for (const [left, right] of distinctPairs) {
      expect(keys.get(left), `${left} / ${right}`).not.toBe(keys.get(right));
    }
  });

  it("adopts the known recurrence and excludes bypasses, unknown witnesses and unrelated refusals", () => {
    const recurrences = equivalentPairs
      .filter(([left]) => left === "solUltra")
      .flatMap(([left, right]) => [left, right]);
    const existing = new Set<number>();
    const proposed = new Set<FailureCauseKey>();
    for (const id of recurrences) {
      const failure = exportFailure(corpusFailure(id))!;
      if (failure.adoptedItemId === null) proposed.add(failure.canonicalCauseKey);
      else existing.add(failure.adoptedItemId);
    }
    expect(existing).toEqual(new Set([9409]));
    expect(proposed.size).toBe(0);
    for (const id of [
      "bypass",
      "unknownCatalog",
      "otherOperation",
      "otherComponent",
      "otherProvider",
      "rateLimited",
      "codedRateLimit",
    ] satisfies CorpusCase[]) {
      expect(exportFailure(corpusFailure(id))?.adoptedItemId, id).toBeNull();
    }
  });

  it("splits typed option refusals by verified catalog verdict without adopting unrelated options", () => {
    const option = corpusFailure("optionUnsupported");
    const outcomes = [true, false, null].map((catalogAdvertised) =>
      exportFailure({ ...option, catalogAdvertised, variant: { provider: "claude" } })!,
    );
    expect(new Set(outcomes.map((row) => row.canonicalCauseKey)).size).toBe(3);
    expect(outcomes.every((row) => row.adoptedItemId === null)).toBe(true);
    expect(outcomes[2]?.causeKey).toBe(goldenKeys.optionUnsupported);
    const other = corpusFailure("codedRateLimit");
    expect(exportFailure({ ...other, catalogAdvertised: false })?.causeKey).toBe(
      goldenKeys.codedRateLimit,
    );
  });

  it("resolves chained duplicate and migration aliases and restores the original key on split", () => {
    const original = goldenKeys.bypass;
    const intermediate = goldenKeys.unknownCatalog;
    const keeper = goldenKeys.solUltra;
    const migrated = `fpv2:${"f".repeat(64)}` as const;
    const links = new Map<FailureCauseKey, FailureCauseKey>([
      [original, intermediate],
      [intermediate, keeper],
      [migrated, keeper],
    ]);
    const items = new Map([[original, 1234]]);

    expect(exportFailure(corpusFailure("bypass"), { version: 1, links, items })).toMatchObject({
      causeKey: original,
      canonicalCauseKey: keeper,
      adoptedItemId: 9409,
    });
    expect(resolveFailureCause(migrated, { version: 1, links, items })).toEqual({
      key: keeper,
      itemId: 9409,
    });
    links.delete(original);
    expect(exportFailure(corpusFailure("bypass"), { version: 1, links, items })).toMatchObject({
      causeKey: original,
      canonicalCauseKey: original,
      adoptedItemId: 1234,
    });
    expect(resolveFailureCause(keeper, { version: 1, items: new Map([[keeper, null]]) })).toEqual({
      key: keeper,
      itemId: null,
    });
    links.set(keeper, intermediate);
    expect(exportFailure(corpusFailure("solUltra"), { version: 1, links })).toBeNull();
  });
});

describe("failure export boundary", () => {
  it("projects exactly the versioned schema and scopes evidence to its machine", () => {
    const input = corpusFailure("solUltra");
    const exported = exportFailure(input);
    expect(exported).toStrictEqual({
      version: 1,
      causeKey: goldenKeys.solUltra,
      canonicalCauseKey: goldenKeys.solUltra,
      fingerprintTag: "fp:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
      adoptedItemId: 9409,
      code: "effort_catalog_mismatch",
      component: "delegation",
      operation: "delegate_task",
      producer: "mcp",
      machineAlias: "machine1:69ca2545dbf71e1966d43458b1340fcb2feea5034714a6f7521b548ac580080e",
      variant: {
        provider: "codex",
        effort: "ultra",
        model: "model1:fb61763339e9dbd5479b275fc1687f5c9a19eb79558f4a5f1925fcbf85801476",
        account: null,
        build: null,
      },
      count: 1,
      firstSeen: "2026-12-01T00:00:00.000Z",
      lastSeen: "2026-12-01T00:00:00.000Z",
      evidenceHandle: "ev1:024ccbf6e3dbcdcb95316d5441c6c444c65447a20c2db6da264bc3bcc05acd94",
      summary: "Codex refused a reasoning effort advertised by the model catalog.",
    });
    expect(exportFailure({ ...input, machine: "replica-b" })?.evidenceHandle).not.toBe(
      exported?.evidenceHandle,
    );
    expect(exportFailure({ ...input, catalogAdvertised: false })?.code).toBe(
      "effort_catalog_bypass",
    );
    expect(
      exportFailure({ ...input, variant: { ...input.variant, effort: "persistent" } })?.variant
        .effort,
    ).toBe("persistent");
  });

  it("keeps local strings and their reversible encodings out of the outbound payload", () => {
    const trap = [
      "Alice Example",
      "alice.example@example.test",
      "dummy-secret-7138169",
      "/home/private-user/keyfile",
      "provider line 1\nprovider line 2",
    ].join(" ");
    const input = {
      component: trap,
      operation: trap,
      producer: trap,
      machine: trap,
      code: trap,
      message: trap,
      maskedTemplate: trap,
      time: Date.UTC(2026, 11, 1),
      evidence: trap,
      variant: { provider: trap, model: trap, effort: trap, account: trap, build: trap },
      extraProse: trap,
    };
    const fakeSink: string[] = [];
    for (const local of [
      input,
      { ...input, code: null },
      { ...input, code: null, maskedTemplate: null },
    ]) {
      const exported = exportFailure(local);
      expect(exported).toMatchObject({
        code: null,
        component: null,
        operation: null,
        producer: null,
        variant: { provider: null, effort: null },
      });
      fakeSink.push(JSON.stringify(exported));
    }
    for (const payload of fakeSink) {
      for (const value of [
        "Alice Example",
        "alice.example@example.test",
        "dummy-secret-7138169",
        "/home/private-user/keyfile",
        "provider line 1",
        "provider line 2",
        trap,
      ]) {
        expect(payload).not.toContain(value);
        expect(payload).not.toContain(encodeURIComponent(value));
        expect(payload).not.toContain(Buffer.from(value).toString("base64"));
        expect(payload).not.toContain(Buffer.from(value).toString("hex"));
      }
    }
    expect(exportFailure({ ...input, time: trap })).toBeNull();
  });

  it("bounds malformed inputs without assigning a catch-all key", () => {
    const input = corpusFailure("solUltra");
    const invalid: ReadonlyArray<Partial<LocalFailure>> = [
      { component: "" },
      { operation: "a".repeat(129) },
      { time: "2026-02-30T12:00:00Z" },
      { time: Infinity },
      { time: 8.64e15 },
      { message: "x".repeat(4_097) },
      { message: "<PATH> <UUID>" },
      { message: "" },
    ];
    for (const override of invalid) {
      expect(exportFailure({ ...input, ...override })).toBeNull();
    }
    const oversized = "a".repeat(513);
    expect(
      exportFailure({
        ...input,
        machine: oversized,
        evidence: oversized,
        variant: { provider: "codex", model: oversized, account: oversized, build: oversized },
      }),
    ).toMatchObject({
      machineAlias: null,
      evidenceHandle: null,
      variant: { model: null, account: null, build: null },
    });
  });
});
