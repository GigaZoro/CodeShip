import { describe, expect, it } from "@effect/vitest";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import {
  packedRecordDecodes,
  packedRecordStats,
  packRecords,
  releaseRecords,
} from "./usagePackedRecords.ts";
import { scanCacheDocumentPieces, type CachedFile } from "./usageScanCache.ts";

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

const RECORDS: readonly UsageRecord[] = [
  record(),
  record({
    timestampMs: 1_786_000_360_000,
    model: "claude-opus-5-5",
    rateModel: "claude-opus-5",
    sessionId: "session-b",
    speed: "fast",
    cacheCreation1hTokens: 8,
    reportedCostUsd: 0.25,
    dedupeKey: null,
  }),
  record({ timestampMs: 1_785_999_000_000, dedupeKey: "msg_3:" }),
];

const KEYED = { ...record(), dedupeKey: "msg_9:" };

function row(overrides: Partial<CachedFile> = {}): CachedFile {
  return {
    size: 300,
    mtimeMs: 1_786_000_400_000,
    observedAtMs: 1_786_000_500_000,
    provider: "claude",
    records: RECORDS,
    tailRecords: [record({ timestampMs: 1_786_000_420_000, dedupeKey: "msg_4:" })],
    malformedRecords: [1_786_000_100_000],
    position: { resumeOffset: 280, guardLength: 64, guardHash: 7, state: null },
    priorReads: [1_786_000_000_000],
    ...overrides,
  };
}

const saved = (entry: CachedFile) =>
  [...scanCacheDocumentPieces([["/a.jsonl", entry]], {})].join("");

describe("packed usage records", () => {
  it("decodes a packed row's records unchanged on first read and keeps them until released", () => {
    const packed = packRecords(row())!;
    const before = packedRecordDecodes();

    expect(packedRecordStats(packed)).toEqual({ count: 3, latestMs: 1_786_000_360_000 });
    expect(packedRecordDecodes()).toBe(before);
    expect(packed.records).toEqual(RECORDS);
    expect(packed.records).toBe(packed.records);
    expect(packedRecordDecodes()).toBe(before + 1);
    expect(releaseRecords(packed)).toBe(true);
    expect(releaseRecords(packed)).toBe(false);
    expect(packed.records).toEqual(RECORDS);
    expect(packedRecordDecodes()).toBe(before + 2);
  });

  it("saves a packed row exactly as the row it packed", () => {
    const entry = row();

    expect(saved(packRecords(entry)!)).toBe(saved(entry));
  });

  it("keeps every other field and turns a spread copy back into a plain row", () => {
    const entry = row();
    const packed = packRecords(entry)!;
    const copy = { ...packed, missingSinceMs: 1_786_000_600_000 };

    expect({ ...packed }).toEqual(entry);
    expect(packedRecordStats(copy)).toBeUndefined();
    expect(packRecords(packed)).toBeUndefined();
    expect(packRecords(copy)).toBeDefined();
  });

  it.each([
    ["no records", row({ records: [] })],
    [
      "an unresolved service tier",
      row({ records: [record({ unresolvedServiceTierTurnId: "t" })] }),
    ],
    ["another provider's record", row({ records: [record({ provider: "codex" })] })],
    ["a record the saved format cannot carry", row({ records: [record({ timestampMs: NaN })] })],
    ["superseded records", row({ superseded: [{ record: KEYED, seenMs: 1, sinceMs: 2 }] })],
    ["peer tails", row({ peerTails: [{ record: KEYED, seenMs: 1, size: 10 }] })],
    ["peer tail groups", row({ peerTailGroups: [{ group: "g", seenMs: 1, size: 10, next: 2 }] })],
  ])("leaves a row with %s plain", (_case, entry) => {
    expect(packRecords(entry)).toBeUndefined();
  });
});
