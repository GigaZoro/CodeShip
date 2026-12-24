import { describe, expect, it } from "@effect/vitest";

import {
  carrySuperseded,
  decodeScanCache,
  hasRetainedSuperseded,
  isFullSaveDue,
  isScanCacheInput,
  isScanCacheTemporaryName,
  MAX_PACKED_RECORDS,
  markMissing,
  markPresent,
  pruneSuperseded,
  retainedSuperseded,
  mergeCachedSource,
  mergeScanEntry,
  packedRecordDecodes,
  packedRecordStats,
  packRecords,
  PREVIOUS_SCAN_CACHE_DIRECTORY_NAMES,
  releaseRecords,
  SCAN_CACHE_PIECE_CHARS,
  scanCacheDocumentPieces,
  settleTailGroups,
  USAGE_SCAN_CACHE_VERSION,
  type CachedFile,
  type CachedSource,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";
import { seededRandom } from "../testUtils/seededRandom.ts";
import { initialCodexScanState, parseCodexLine } from "../provider/Drivers/codexUsage.ts";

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

const museCall = (id: string, outputTokens: number) =>
  record({
    provider: "muse",
    dedupeKey: JSON.stringify(["muse", id]),
    totals: { ...record().totals, outputTokens },
  });

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    state: null,
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      observedAtMs: mtimeMs,
      provider: "claude",
      records,
      tailRecords: [],
      malformedRecords: [],
      position: position(),
    });
  }
  return cache;
}

const encode = (cache: ScanCache, extra: Readonly<Record<string, unknown>> = {}) =>
  [...scanCacheDocumentPieces(cache, extra)].join("");
const reload = (entry: CachedFile) =>
  decodeScanCache(JSON.parse(encode(new Map([["/a", entry]]))), TEST_FORMAT_MAP).get("/a")!;

describe("scan cache store names", () => {
  const writer = "0f8a1c2e-5b7d-4e9f-a3c6-1d2b4e6f8a0c";
  it.each([
    [`${writer}-1.json`, "input"],
    [`legacy-${writer}-usage-scan-cache-v9.json`, "input"],
    [`${writer}-12.json.tmp`, "temporary"],
    [`${writer}-1.json.Xq3fZ9`, "temporary"],
    ["t3-write-Xq3fZ9", "temporary"],
    [`${writer}-1.json.`, "other"],
    ["t3-write-", "other"],
    [`legacy-${writer}-usage-scan-cache-v9.json.tmp`, "other"],
    ["usage-scan-cache-v9.json.tmp", "other"],
    ["notes.txt", "other"],
  ] as const)("reads %s as %s", (name, kind) => {
    expect([isScanCacheInput(name), isScanCacheTemporaryName(name)]).toEqual([
      kind === "input",
      kind === "temporary",
    ]);
  });
});

describe("scan cache round trip", () => {
  it("restores cached history unchanged except for Claude local placeholders", () => {
    const original = cacheWith([
      [
        "/a.jsonl",
        100,
        [
          record(),
          record({
            dedupeKey: "msg_2:",
            model: "claude-opus-5-5",
            speed: "fast",
            cacheCreation1hTokens: 8,
          }),
        ],
      ],
      [
        "/b.jsonl",
        200,
        [
          record({
            sessionId: "session-b",
            reportedCostUsd: 1.5,
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
          }),
        ],
      ],
    ]);
    original.set("/grok.jsonl", {
      size: 40,
      malformedRecords: [1, 2],
      mtimeMs: 300,
      observedAtMs: 350,
      missingSinceMs: 500,
      presentSinceMs: 450,
      provider: "grok",
      records: [
        record({
          provider: "grok",
          model: "grok-4.5-build",
          modelCalls: 8,
          dedupeKey: "s:p:grok-4.5-build",
        }),
        record({ provider: "grok", model: "<synthetic>", dedupeKey: "s:p:<synthetic>" }),
      ],
      tailRecords: [record({ provider: "grok", model: "<synthetic>", dedupeKey: null })],
      position: position({ resumeOffset: 30, guardLength: 30, guardHash: 123 }),
    });
    const state = initialCodexScanState();
    for (const line of [
      { type: "session_meta", payload: { id: "session-c", model_provider: "openai" } },
      { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "native-turn" } },
      {
        type: "event_msg",
        timestamp: "2026-08-01T10:00:00Z",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 1, output_tokens: 2 } },
        },
      },
    ])
      parseCodexLine(JSON.stringify(line), state);
    const pending = {
      ...record({
        provider: "codex",
        model: "gpt-6-astra",
        sessionId: "session-c",
        dedupeKey: null,
      }),
      unresolvedServiceTierTurnId: "native-turn",
    };
    const pendingTail = { ...pending, unresolvedServiceTierTurnId: "native-tail" };
    original.set("/codex.jsonl", {
      size: 80,
      malformedRecords: [1, 2, 3],
      mtimeMs: 400,
      observedAtMs: 450,
      provider: "codex",
      records: [
        record({
          provider: "codex",
          model: "gpt-6-astra",
          rateModel: "gpt-6",
          dedupeKey: null,
          speed: "ultrafast",
        }),
        pending,
      ],
      tailRecords: [pendingTail],
      position: position({ state }),
    });

    original.set("/a.jsonl", {
      ...original.get("/a.jsonl")!,
      tailRecords: [record({ dedupeKey: "msg_tail:" })],
    });
    const claude = original.get("/a.jsonl")!;
    const cached = new Map(original);
    cached.set("/a.jsonl", {
      ...claude,
      records: [...claude.records, record({ model: "<synthetic>" })],
      tailRecords: [
        ...claude.tailRecords,
        record({ model: "<synthetic>", dedupeKey: "msg_tail:" }),
      ],
    });
    const restored = decodeScanCache(JSON.parse(encode(cached, {})), TEST_FORMAT_MAP);

    expect(restored.size).toBe(4);
    expect(restored).toEqual(original);
    const encoded = JSON.parse(encode(original));
    const { mt: _dates, ...undated } = encoded.files["/codex.jsonl"]!;
    const reparsed = decodeScanCache(
      { ...encoded, files: { ...encoded.files, "/codex.jsonl": undated } },
      TEST_FORMAT_MAP,
    ).get("/codex.jsonl")!;
    expect(reparsed.needsReparse).toBe(true);
    expect(reparsed.size).toBe(original.get("/codex.jsonl")!.size);
    expect(reparsed.position.resumeOffset).toBe(0);
    expect(reparsed.records).toEqual(original.get("/codex.jsonl")!.records);
    expect(reparsed.malformedRecords).toEqual([]);
  });

  it.each([5, 6, 7, 8, 10, 11, 12, 13])(
    "retains v%s history and compatible positions but invalidates obsolete state",
    (version) => {
      const original = cacheWith([["/gone.jsonl", 100, [record({ speed: "fast" })]]]);
      original.set("/gone-codex.jsonl", {
        ...original.get("/gone.jsonl")!,
        provider: "codex",
        malformedRecords: [1],
        records: [record({ provider: "codex", speed: "fast", dedupeKey: null })],
        position: position({
          state: {
            ...(version >= 6 ? initialCodexScanState() : {}),
            model: "gpt-6-astra",
            speed: "fast",
            sessionId: "session-a",
            lastUsageSignature: null,
            sawSessionMeta: true,
            suppressingForkCopies: false,
            forkCopyAnchorMs: 0,
          },
        }),
      });
      original.set("/gone-pi.jsonl", {
        ...original.get("/gone.jsonl")!,
        size: 256,
        provider: "pi",
        records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
        malformedRecords: [1, 2, 3],
        position: position({ state: { sessionId: "session-a" } }),
      });
      const cleanCodex = {
        ...original.get("/gone-codex.jsonl")!,
        malformedRecords: [],
      };
      original.set("/clean-codex.jsonl", cleanCodex);
      const encoded = JSON.parse(encode(original, {}));
      const entry = encoded.files["/gone.jsonl"]!;
      const legacy = {
        ...encoded,
        version,
        files: {
          ...encoded.files,
          "/gone.jsonl": {
            s: entry.s,
            m: entry.m,
            p: entry.p,
            r: entry.r,
            t: entry.t,
            o: entry.o,
            gl: entry.gl,
            gh: entry.gh,
            cs: entry.cs,
          },
        },
      };

      const restored = decodeScanCache(JSON.parse(JSON.stringify(legacy)), TEST_FORMAT_MAP);
      expect(restored.get("/gone.jsonl")).toEqual(
        version >= 13
          ? { ...original.get("/gone.jsonl"), legacy: true }
          : {
              ...original.get("/gone.jsonl"),
              needsReparse: true,
              legacy: true,
              position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
            },
      );
      expect(restored.get("/gone-codex.jsonl")).toEqual({
        ...original.get("/gone-codex.jsonl"),
        needsReparse: true,
        legacy: true,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/clean-codex.jsonl")).toEqual({
        ...cleanCodex,
        needsReparse: true,
        legacy: true,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/gone-pi.jsonl")).toEqual(
        version >= 6
          ? { ...original.get("/gone-pi.jsonl"), legacy: true }
          : {
              ...original.get("/gone-pi.jsonl"),
              needsReparse: true,
              legacy: true,
              position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
            },
      );
    },
  );

  it("re-parses a v14 Codex entry that skipped records and restarts a clean one when it grows", () => {
    const codex = (malformedRecords: readonly number[]): CachedFile => ({
      size: 10,
      mtimeMs: 100,
      observedAtMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      malformedRecords,
      position: position({
        state: { ...initialCodexScanState(), model: "gpt-6-astra", sessionId: "session-a" },
      }),
    });
    const original: ScanCache = new Map([
      ["/skipped-codex.jsonl", codex([1])],
      ["/clean-codex.jsonl", codex([])],
    ]);
    const v14 = { ...JSON.parse(encode(original)), version: 14 };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(v14)), TEST_FORMAT_MAP);
    expect(restored.get("/skipped-codex.jsonl")).toEqual({
      ...codex([1]),
      needsReparse: true,
      legacy: true,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    // Served while unchanged, but its state predates the latest snapshot time, so it cannot resume.
    expect(restored.get("/clean-codex.jsonl")).toEqual({
      ...codex([]),
      legacy: true,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    // The migrated entries persist without a state and load again under the current version.
    expect(decodeScanCache(JSON.parse(encode(restored)), TEST_FORMAT_MAP)).toEqual(restored);
  });

  it("restarts a grown v15 Codex entry, whose baseline time can be older than its totals", () => {
    const request = {
      input_tokens: 100,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      total_tokens: 120,
    };
    const entry: CachedFile = {
      size: 10,
      mtimeMs: 100,
      observedAtMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      malformedRecords: [],
      position: position({
        state: {
          ...initialCodexScanState(),
          model: "gpt-6-astra",
          lastCumulativeUsage: request,
          latestCumulativeAtMs: 1_786_000_000_000,
        },
      }),
    };
    const current = JSON.parse(encode(new Map([["/codex.jsonl", entry]])));

    expect(
      decodeScanCache({ ...current, version: 15 }, TEST_FORMAT_MAP).get("/codex.jsonl"),
    ).toEqual({
      ...entry,
      legacy: true,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    expect(decodeScanCache(current, TEST_FORMAT_MAP).get("/codex.jsonl")).toEqual(entry);
  });

  it("re-parses a Claude transcript cached before 1-hour cache writes were counted", () => {
    const original = cacheWith([["/claude.jsonl", 100, [record()]]]);
    const v12 = { ...JSON.parse(encode(original)), version: 12 };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(v12)), TEST_FORMAT_MAP);
    expect(restored.get("/claude.jsonl")).toEqual({
      ...original.get("/claude.jsonl"),
      needsReparse: true,
      legacy: true,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    expect(decodeScanCache(JSON.parse(encode(restored, {})), TEST_FORMAT_MAP)).toEqual(restored);
  });

  it("reads the store of the format before this one", () => {
    expect(PREVIOUS_SCAN_CACHE_DIRECTORY_NAMES[0]).toBe(
      `usage-scan-cache-v${USAGE_SCAN_CACHE_VERSION - 1}`,
    );
  });

  // Before the 2026-12-14 upstream sync, this fork's v18 saved Grok rows without their model calls.
  it.each([
    [16, "s:p:grok-4.5"],
    [16, "s:p:1786000000000:grok-4.5"],
    [18, "s:p:1786000000000:grok-4.5"],
  ])("re-parses v%i Grok transcripts with key %s", (version, dedupeKey) => {
    const original = cacheWith([
      ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5", dedupeKey })]],
    ]);
    original.set("/grok/updates.jsonl", {
      ...original.get("/grok/updates.jsonl")!,
      provider: "grok",
    });
    const encoded = JSON.parse(encode(original));
    const restored = decodeScanCache({ ...encoded, version }, TEST_FORMAT_MAP);
    expect(restored.get("/grok/updates.jsonl")).toEqual({
      ...original.get("/grok/updates.jsonl"),
      needsReparse: true,
      legacy: true,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      records: [
        record({ provider: "grok", model: "grok-4.5", dedupeKey: "s:p:1786000000000:grok-4.5" }),
      ],
    });
  });

  it("encodes a large cache in pieces of bounded size that restore the whole cache", () => {
    const cache = cacheWith(
      Array.from({ length: 1000 }, (_, file) => [
        `/projects/${file}.jsonl`,
        100 + file,
        Array.from({ length: 60 }, (_, line) => record({ dedupeKey: `msg_${file}_${line}:` })),
      ]),
    );
    const sources = { "claude\u0000/projects": { dir: "/projects", volumeId: "1:2" } };
    const rowChars = Math.max(...[...cache].map((row) => encode(new Map([row])).length));
    const pieces = [...scanCacheDocumentPieces(cache, { sources })];

    expect(pieces.length).toBeGreaterThanOrEqual(3);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThan(SCAN_CACHE_PIECE_CHARS + rowChars);
    }
    const document = JSON.parse(pieces.join(""));
    expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
    expect(document.sources).toEqual(sources);
  });

  it("names only the sessions and models of the rows each document holds", () => {
    const cache = cacheWith([
      ["/a.jsonl", 100, [record()]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b", model: "claude-opus-5-5" })]],
    ]);
    expect(JSON.parse(encode(cache)).sessions).toEqual(["session-a", "session-b"]);

    cache.delete("/a.jsonl");
    const document = JSON.parse(encode(cache));
    expect(document).toMatchObject({ models: ["claude-opus-5-5"], sessions: ["session-b"] });
    expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
  });

  it.each([
    { case: "most rows changed", liveRows: 4, staleRows: 3, retirableChars: [], due: true },
    { case: "half the rows changed", liveRows: 4, staleRows: 2, retirableChars: [], due: false },
    {
      case: "too many snapshots",
      liveRows: 4,
      staleRows: 0,
      retirableChars: [1000, ...Array.from({ length: 64 }, () => 1)],
      due: true,
    },
    {
      case: "the most snapshots allowed",
      liveRows: 4,
      staleRows: 0,
      retirableChars: [1000, ...Array.from({ length: 63 }, () => 1)],
      due: false,
    },
    {
      case: "more saved beside the largest",
      liveRows: 4,
      staleRows: 0,
      retirableChars: [100, 60, 41],
      due: true,
    },
    {
      case: "as much saved beside the largest",
      liveRows: 4,
      staleRows: 0,
      retirableChars: [100, 60, 40],
      due: false,
    },
  ])("is due for a full save with $case: $due", ({ due, ...input }) => {
    expect(isFullSaveDue(input)).toBe(due);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    expect(decodeScanCache(null, TEST_FORMAT_MAP).size).toBe(0);
    expect(decodeScanCache("nonsense", TEST_FORMAT_MAP).size).toBe(0);
    expect(
      decodeScanCache({ version: 999, models: [], sessions: [], files: {} }, TEST_FORMAT_MAP).size,
    ).toBe(0);
  });

  it("skips malformed file entries but keeps good ones", () => {
    const encoded = JSON.parse(encode(cacheWith([["/good.jsonl", 100, [record()]]]), {}));
    const withJunk = {
      ...encoded,
      files: { ...encoded.files, "/bad.jsonl": { s: "nope", m: 1, p: "claude", r: [] } },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(withJunk)), TEST_FORMAT_MAP);
    expect([...restored.keys()]).toEqual(["/good.jsonl"]);
  });

  it.each([
    ["a string", "500", undefined],
    ["NaN", Number.NaN, undefined],
    ["a negative time", -1, undefined],
    ["a fraction", 1.5, undefined],
    // The service counts a time ahead of its clock from now, so the decoder keeps it.
    ["far ahead of the clock", 1e15, 1e15],
  ])("keeps a row whose presence times are %s", (_name, time, decoded) => {
    const encoded = JSON.parse(encode(cacheWith([["/a.jsonl", 100, [record()]]]), {}));
    const document = {
      ...encoded,
      files: { "/a.jsonl": { ...encoded.files["/a.jsonl"], ms: time, ps: time } },
    };

    const restored = decodeScanCache(document, TEST_FORMAT_MAP).get("/a.jsonl");
    expect(restored?.records).toHaveLength(1);
    expect(restored?.missingSinceMs).toBe(decoded);
    expect(restored?.presentSinceMs).toBe(decoded);
  });

  it("drops the whole entry when any row is corrupt, forcing a cold re-parse", () => {
    const encoded = JSON.parse(
      encode(cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:" })]]]), {}),
    );
    const rows = encoded.files["/a.jsonl"]!.r;
    const poisoned = {
      ...encoded,
      files: {
        "/a.jsonl": {
          ...encoded.files["/a.jsonl"]!,
          r: [rows[0]!, [...rows[1]!.slice(0, 3), "not-a-number", ...rows[1]!.slice(4)]],
        },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(poisoned)), TEST_FORMAT_MAP);
    expect(restored.has("/a.jsonl")).toBe(false);
  });
});

describe("scan cache merge", () => {
  const row = (overrides: Partial<CachedFile> = {}): CachedFile => ({
    size: 100,
    mtimeMs: 1_000,
    observedAtMs: 2_000,
    provider: "claude",
    records: [record()],
    tailRecords: [],
    malformedRecords: [],
    position: position(),
    ...overrides,
  });

  const codexReadAcrossMidnight = (resolvedIndex: 0 | 1) =>
    row({
      provider: "codex",
      records: ["2026-08-01T23:59:59Z", "2026-08-02T00:00:01Z"].map((time, index) =>
        record({
          provider: "codex",
          model: "gpt-5",
          timestampMs: Date.parse(time),
          dedupeKey: null,
          ...(index === resolvedIndex
            ? { speed: "fast" }
            : { unresolvedServiceTierTurnId: "d9b9635f-1fc8-4d62-927a-cf8ed6499355" }),
        }),
      ),
    });

  it.each([
    ["the later observation over a larger file", row({ observedAtMs: 2_001 }), row({ size: 900 })],
    [
      "the same simultaneous rewrite when the sizes and read times tie",
      row({ records: [record({ dedupeKey: "a:" })] }),
      row({ records: [record({ dedupeKey: "b:" })] }),
    ],
    [
      "a current row over a legacy row seen at the same time",
      row(),
      row({ legacy: true, size: 900 }),
    ],
    [
      "a current row over a row that needs a re-parse",
      row(),
      row({ needsReparse: true, size: 900 }),
    ],
    [
      "the larger of two legacy rows",
      row({ legacy: true, size: 200 }),
      row({ needsReparse: true }),
    ],
    ["the larger of two current rows", row({ size: 200 }), row()],
    [
      "a read whose speed tier resolved over the same read before it did",
      row(),
      row({ records: [record({ unresolvedServiceTierTurnId: "turn-a" })] }),
    ],
    [
      "the read with fewer unresolved speed tiers counting its tail",
      row({ tailRecords: [record()] }),
      row({ tailRecords: [record({ unresolvedServiceTierTurnId: "turn-b" })] }),
    ],
    [
      "the read with fewer unresolved speed tiers over a lower list",
      row({ records: [record({ unresolvedServiceTierTurnId: "turn-b" })] }),
      row({
        records: [
          record({ unresolvedServiceTierTurnId: "turn-a" }),
          record({ unresolvedServiceTierTurnId: "turn-b" }),
        ],
      }),
    ],
    [
      "the first record fast when two day windows each resolve one record of the same Codex turn",
      codexReadAcrossMidnight(0),
      codexReadAcrossMidnight(1),
    ],
    [
      "one of two reads that each resolved a different speed tier",
      row({ records: [record({ unresolvedServiceTierTurnId: "turn-a" })] }),
      row({ records: [record({ unresolvedServiceTierTurnId: "turn-b" })] }),
    ],
  ])("keeps %s in either order", (_name, winner, loser) => {
    const merged = mergeScanEntry(winner, loser);
    expect(merged).toMatchObject(winner);
    expect(mergeScanEntry(loser, winner)).toEqual(merged);
    expect(mergeScanEntry(winner, winner)).toBe(winner);
  });

  it("dates each displaced key from the first read after its last sighting across peers", () => {
    const snapshots = ["a:", "b:", "a:", "c:", "d:"].map((dedupeKey, index) =>
      row({ observedAtMs: (index + 1) * 10, records: [record({ dedupeKey })] }),
    );
    const merged = snapshots.reduce(mergeScanEntry);
    for (const order of [
      [4, 3, 2, 1, 0],
      [0, 3, 4, 1, 2],
      [3, 1, 2, 4, 0],
    ]) {
      expect(
        order.map((index) => snapshots[index]!).reduce((a, b) => reload(mergeScanEntry(a, b))),
      ).toEqual(merged);
    }
    expect(
      merged.superseded?.map(({ record, seenMs, sinceMs }) => [record.dedupeKey, seenMs, sinceMs]),
    ).toEqual([
      ["a:", 30, 40],
      ["b:", 20, 30],
      ["c:", 40, 50],
    ]);
    const pruned = reload(pruneSuperseded(merged, 100, 40));
    expect(mergeScanEntry(pruned, snapshots[1]!)).toEqual(pruned);
    expect(
      retainedSuperseded(pruned, 40, "claude")
        .map((entry) => entry.dedupeKey)
        .sort(),
    ).toEqual(["a:", "c:"]);
  });

  it("keeps one historical value when simultaneous reads disagree about the same call", () => {
    const larger = row({ size: 200, records: [record({ reportedCostUsd: 9 })] });
    const smaller = row({ size: 100, records: [record({ reportedCostUsd: 1 })] });
    const later = row({ observedAtMs: 3000, records: [] });
    const tied = mergeScanEntry(larger, smaller);
    expect(tied.records).toEqual(larger.records);
    expect(retainedSuperseded(tied, 0, "claude")).toEqual([]);
    const merged = mergeScanEntry(tied, later);
    expect(retainedSuperseded(merged, 0, "claude")).toHaveLength(1);
    expect(mergeScanEntry(mergeScanEntry(later, smaller), larger)).toEqual(merged);
    expect(mergeScanEntry(mergeScanEntry(later, larger), smaller)).toEqual(merged);
    const clockBehind = reload(pruneSuperseded(tied, 1_500, 1_480));
    expect(mergeScanEntry(clockBehind, reload(clockBehind))).toEqual(clockBehind);
  });

  it.each(["claude", "muse"] as const)(
    "counts ambiguous %s identities together only when one version contained both",
    (provider) => {
      const call = (index: number) =>
        record({
          provider,
          dedupeKey:
            provider === "claude"
              ? `msg:req:advisor:${index}`
              : JSON.stringify(["muse", `envelope-${index}`]),
        });
      const both = row({ provider, records: [call(0), call(1)] });
      const renamed = row({ provider, records: [call(2)] });
      const firstOnly = row({ provider, records: [call(0)] });
      const replaced = row({ provider, observedAtMs: 3000, records: [] });
      const merged = [both, firstOnly, renamed, replaced].reduce(mergeScanEntry);
      for (const order of [
        [replaced, renamed, firstOnly, both],
        [firstOnly, renamed, replaced, both],
        [replaced, both, firstOnly, renamed],
      ]) {
        expect(order.reduce((a, b) => reload(mergeScanEntry(a, b)))).toEqual(merged);
      }
      expect(retainedSuperseded(merged, 0, provider)).toEqual(both.records);
      expect(
        retainedSuperseded([firstOnly, renamed, replaced].reduce(mergeScanEntry), 0, provider),
      ).toHaveLength(1);
    },
  );

  it.each(["muse", "claude"] as const)(
    "reserves a surviving %s call before matching its co-observed sibling",
    (provider) => {
      const call = (key: string) =>
        record({
          provider,
          dedupeKey: provider === "muse" ? JSON.stringify(["muse", key]) : key,
          totals: { ...record().totals, outputTokens: 5 },
        });
      const first = call("a:");
      const second = call(provider === "muse" ? "b:" : ":request");
      const both = row({ provider, observedAtMs: 10, records: [first, second] });
      const surviving = row({ provider, observedAtMs: 20, records: [first] });
      const empty = row({ provider, observedAtMs: 30, records: [] });
      const tokens = (entry: CachedFile, cutoff = 0) =>
        [...entry.records, ...retainedSuperseded(entry, cutoff, provider)].reduce(
          (sum, record) => sum + record.totals.outputTokens,
          0,
        );
      expect(tokens(mergeScanEntry(both, surviving))).toBe(10);
      const renamed = row({
        provider,
        observedAtMs: 20,
        records: [call(provider === "muse" ? "renamed" : "a:request")],
      });
      expect(tokens(mergeScanEntry(both, renamed))).toBe(10);
      const elsewhere = (key: string) => ({
        ...call(key),
        sessionId: "elsewhere",
        timestampMs: 100,
      });
      const twoSessions = {
        ...both,
        records: [first, second, elsewhere("z:"), elsewhere(":other")],
      };
      const mixed = mergeScanEntry(twoSessions, {
        ...surviving,
        records: [first, elsewhere("z:other")],
      });
      expect(tokens(mixed)).toBe(20);
      expect(retainedSuperseded(mixed, 0, provider)).toContainEqual(second);
      const merged = [both, surviving, empty].reduce(mergeScanEntry);
      expect(tokens(merged)).toBe(10);
      expect(tokens(merged, 21)).toBe(5);
      expect(tokens(merged, 31)).toBe(0);
      for (const order of [
        [empty, both, surviving],
        [surviving, empty, both],
        [empty, surviving, both],
      ]) {
        const restored = decodeScanCache(
          JSON.parse(encode(new Map([["/a", order.reduce(mergeScanEntry)]]))),
          TEST_FORMAT_MAP,
        ).get("/a");
        expect(restored).toEqual(merged);
      }
    },
  );

  it("discards older identities when a different provider read the same path", () => {
    const before = row({ observedAtMs: 10 });
    const switched = row({ observedAtMs: 20, provider: "codex", records: [] });
    const after = row({ observedAtMs: 30, records: [] });
    const merged = mergeScanEntry(mergeScanEntry(before, switched), after);
    expect(merged.superseded).toBeUndefined();
    expect(mergeScanEntry(mergeScanEntry(after, before), switched)).toEqual(merged);
    expect(mergeScanEntry(mergeScanEntry(after, switched), before)).toEqual(merged);
  });

  it("promotes a parsed EOF record only after a full read confirms its replacement", () => {
    const previous = row({ records: [], tailRecords: [record()] });
    const complete = row({ observedAtMs: 3000, records: [record({ dedupeKey: "other:" })] });
    const liveKeys = new Set(["other:"]);
    expect(
      carrySuperseded(complete, previous, { retainedPrefix: previous, liveKeys }).superseded,
    ).toBeUndefined();
    expect(mergeScanEntry(complete, previous).superseded).toBeUndefined();
    const replaced = carrySuperseded(complete, previous, { liveKeys });
    expect(retainedSuperseded(replaced, 3000, "claude")).toEqual(previous.tailRecords);
    const tentative = row({ observedAtMs: 4000, records: [], tailRecords: previous.tailRecords });
    const overlapped = carrySuperseded(tentative, replaced, { liveKeys: new Set(["msg_1:"]) });
    expect(retainedSuperseded(overlapped, 0, "claude")).toEqual(complete.records);
    const appended = { ...complete, observedAtMs: 5000 };
    const corrected = carrySuperseded(appended, overlapped, {
      retainedPrefix: overlapped,
      liveKeys,
    });
    expect(retainedSuperseded(corrected, 3000, "claude")).toEqual(previous.tailRecords);
  });

  it("keeps peer EOF usage only when the next observed size proves a replacement", () => {
    const previous = row({ size: 240, records: [], tailRecords: [record()] });
    const merge = (a: CachedFile, b: CachedFile) => reload(mergeScanEntry(a, b));
    const later = row({ observedAtMs: 4000, size: 300, records: [] });
    for (const size of [0, 100, 240, 300]) {
      const replacement = row({ observedAtMs: 3000, size, records: [] });
      const expected = size < previous.size ? previous.tailRecords : [];
      for (const order of [
        [previous, replacement, later],
        [previous, later, replacement],
        [replacement, later, previous],
      ]) {
        const entry = order.reduce(merge);
        expect(retainedSuperseded(entry, 3000, "claude")).toEqual(expected);
        expect(retainedSuperseded(entry, 3001, "claude")).toEqual([]);
      }
    }
    const completion = { ...later, observedAtMs: 2500 };
    const truncation = { ...later, size: 0 };
    expect(
      retainedSuperseded([previous, truncation, completion].reduce(merge), 0, "claude"),
    ).toEqual([]);
  });

  it("keeps the latest confirmed value and expiry for a call first witnessed at EOF", () => {
    const old = museCall("A", 1);
    const sibling = museCall("B", 2);
    const latest = museCall("A", 99);
    const first = row({
      provider: "muse",
      observedAtMs: 10,
      size: 100,
      records: [sibling],
      tailRecords: [old],
    });
    const empty = row({ provider: "muse", observedAtMs: 20, size: 0, records: [] });
    const returned = row({ provider: "muse", observedAtMs: 30, size: 80, records: [latest] });
    const last = row({ provider: "muse", observedAtMs: 40, size: 90, records: [sibling] });
    const merge = (a: CachedFile, b: CachedFile) => reload(mergeScanEntry(a, b));
    const orders = (rows: readonly CachedFile[]): CachedFile[][] =>
      rows.length === 0
        ? [[]]
        : rows.flatMap((item) =>
            orders(rows.filter((other) => other !== item)).map((rest) => [item, ...rest]),
          );
    for (const order of orders([first, empty, returned, last])) {
      const merged = order.reduce(merge);
      for (const cutoff of [20, 21, 40])
        expect(retainedSuperseded(merged, cutoff, "muse")).toEqual([latest]);
      expect(retainedSuperseded(merged, 41, "muse")).toEqual([]);
    }
    for (const cutoff of [21, 31]) {
      const pruned = reload(pruneSuperseded([first, empty, returned].reduce(merge), 35, cutoff));
      expect(pruned.peerTails).toBeUndefined();
      expect(retainedSuperseded(merge(pruned, last), 40, "muse")).toEqual([latest]);
    }
    const prunedBeforeReturn = reload(pruneSuperseded([first, empty, last].reduce(merge), 113, 21));
    for (const merged of [
      merge(prunedBeforeReturn, returned),
      merge(returned, prunedBeforeReturn),
    ]) {
      for (const cutoff of [21, 40])
        expect(retainedSuperseded(merged, cutoff, "muse")).toEqual([latest]);
      expect(retainedSuperseded(merged, 41, "muse")).toEqual([]);
    }
    const completion = { ...empty, observedAtMs: 15, size: first.size + 1 };
    expect(
      retainedSuperseded([first, empty, returned, last, completion].reduce(merge), 40, "muse"),
    ).toEqual([]);
    const completedBeforePrune = reload(
      pruneSuperseded([first, completion, empty, last].reduce(merge), 40, 21),
    );
    for (const merged of [
      merge(completedBeforePrune, returned),
      merge(merge(prunedBeforeReturn, returned), completion),
      merge(merge(prunedBeforeReturn, completion), returned),
      merge(prunedBeforeReturn, merge(completion, returned)),
    ]) {
      for (const cutoff of [21, 40, 41])
        expect(retainedSuperseded(merged, cutoff, "muse")).toEqual([]);
    }
    const prunedWithoutFirst = reload(
      pruneSuperseded([completion, empty, last].reduce(merge), 113, 21),
    );
    const lateFirst = merge(merge(prunedWithoutFirst, returned), first);
    expect(lateFirst.peerTails).toBeUndefined();
    expect(
      hasRetainedSuperseded(
        merge(reload(pruneSuperseded([empty, last].reduce(merge), 113, 21)), first),
        21,
      ),
    ).toBe(false);
    expect(retainedSuperseded(reload(pruneSuperseded(lateFirst, 123, 31)), 31, "muse")).toEqual([]);
  });

  it("proves a peer EOF tail only from the read right after it, not one past expired reads", () => {
    const prune = (entry: CachedFile) => reload(pruneSuperseded(entry, 351, 331));
    const held = row({
      provider: "muse",
      observedAtMs: 330,
      records: [museCall("B", 3)],
      tailRecords: [museCall("D", 7)],
      priorReads: [[328, 100]],
      expiredThroughMs: 327,
    });
    const peer = row({
      provider: "muse",
      observedAtMs: 134,
      size: 200,
      records: [museCall("A", 1)],
      tailRecords: [museCall("D", 7)],
      expiredThroughMs: 134,
    });
    const prunedFirst = prune(mergeScanEntry(prune(held), peer));
    expect(prunedFirst.peerTailGroups).toBeUndefined();
    expect(prunedFirst).toEqual(prune(mergeScanEntry(held, peer)));
  });

  it("keeps the held row when nothing tells two rows apart", () => {
    const held = row();
    expect(mergeScanEntry(held, row())).toBe(held);
  });

  it.each([
    [
      "a missing time found after the winning read",
      row({ observedAtMs: 2_001 }),
      row({ missingSinceMs: 3_000 }),
      3_000,
    ],
    [
      "no missing time from before the winning read",
      row({ observedAtMs: 4_000 }),
      row({ missingSinceMs: 3_000 }),
      undefined,
    ],
    [
      "the later of two missing times for one read",
      row({ missingSinceMs: 3_000 }),
      row({ missingSinceMs: 5_000 }),
      5_000,
    ],
    [
      "no missing time from before a listing found the file back",
      row({ presentSinceMs: 3_000 }),
      row({ missingSinceMs: 2_500 }),
      undefined,
    ],
    [
      "a missing time from after a listing found the file back",
      row({ presentSinceMs: 3_000 }),
      row({ missingSinceMs: 4_000 }),
      4_000,
    ],
  ])("gives the winning row %s in either order", (_name, left, right, missingSinceMs) => {
    const observedAtMs = Math.max(left.observedAtMs, right.observedAtMs);
    const presentSinceMs = left.presentSinceMs ?? right.presentSinceMs;
    for (const merged of [mergeScanEntry(left, right), mergeScanEntry(right, left)]) {
      expect(merged.missingSinceMs).toBe(missingSinceMs);
      expect(merged.presentSinceMs).toBe(presentSinceMs);
      expect(merged.observedAtMs).toBe(observedAtMs);
    }
  });

  it.each([
    ["the same millisecond", 3_000],
    ["a clock stepped back", 2_000],
  ])("keeps a file's missing time and its return in order when they come in %s", (_name, atMs) => {
    const missing = markMissing(row({ presentSinceMs: 3_000 }), atMs);
    expect(mergeScanEntry(missing, missing).missingSinceMs).toBe(3_001);
    expect(mergeScanEntry(markPresent(missing, atMs), missing).missingSinceMs).toBeUndefined();
  });

  it("keeps the later source and fills its volume from the same directory", () => {
    const later: CachedSource = { dir: "/projects", volumeId: "", seenAtMs: 2 };
    const earlier: CachedSource = { dir: "/projects", volumeId: "1:2", seenAtMs: 1 };
    const moved: CachedSource = { dir: "/elsewhere", volumeId: "3:4", seenAtMs: 1 };
    const filled = { ...later, volumeId: "1:2" };

    expect(mergeCachedSource(later, earlier)).toEqual(filled);
    expect(mergeCachedSource(earlier, later)).toEqual(filled);
    expect(mergeCachedSource(filled, earlier)).toBe(filled);
    expect(mergeCachedSource(later, moved)).toBe(later);
    expect(mergeCachedSource({ dir: "/projects", volumeId: "1:2" }, later)).toEqual(filled);
  });
});

describe("scan cache retention", () => {
  const RETENTION_MS = 20;
  const KEYS = ["A", "B", "C", "D"];
  const merge = (a: CachedFile, b: CachedFile) => reload(mergeScanEntry(a, b));
  const answers = (entry: CachedFile, cutoffMs: number) =>
    [cutoffMs, cutoffMs + 5, cutoffMs + 15].map((at) => retainedSuperseded(entry, at, "muse"));

  function fileVersion(next: () => number, atMs: number): CachedFile {
    const records = KEYS.filter(() => next() < 0.4).map((id) =>
      museCall(id, 1 + Math.floor(next() * 3)),
    );
    const tail = next() < 0.5 ? KEYS[Math.floor(next() * KEYS.length)]! : undefined;
    return {
      size: Math.floor(next() * 5) * 50,
      mtimeMs: atMs,
      observedAtMs: atMs,
      provider: "muse",
      records,
      tailRecords:
        tail === undefined || records.some((item) => item.dedupeKey === museCall(tail, 7).dedupeKey)
          ? []
          : [museCall(tail, 7)],
      malformedRecords: [],
      position: position(),
    };
  }

  interface PeerStep {
    readonly label: string;
    readonly nowMs: number;
    readonly held: CachedFile;
    /** Prunes as this peer's next save does, settling what no unretired input can change. */
    readonly prune: (entry: CachedFile) => CachedFile;
  }

  interface PeerVisits {
    readonly merge?: (step: PeerStep, input: CachedFile) => void;
    readonly stale?: (step: PeerStep, input: CachedFile) => void;
    readonly row?: (step: PeerStep) => void;
  }

  /**
   * Three peers read one changing file, merge each other's snapshots in random order and prune.
   * A full save that leaves no unmerged peer snapshot settles everything before its cutoff.
   */
  function runPeers(seed: number, steps: number, visits: PeerVisits) {
    const next = seededRandom(seed);
    const held: (CachedFile | undefined)[] = [undefined, undefined, undefined];
    const settledThroughMs = held.map(() => -Infinity);
    const merged = held.map(() => new Set<CachedFile>());
    let snapshots: { readonly writer: number; readonly row: CachedFile }[] = [];
    const written: CachedFile[] = [];
    let file = fileVersion(next, 0);
    let quietUntilMs = 0;
    for (let nowMs = 1; nowMs <= steps; nowMs++) {
      if (nowMs >= quietUntilMs && next() < 0.03)
        quietUntilMs = nowMs + Math.floor(RETENTION_MS * (1 + next()));
      if (nowMs >= quietUntilMs && next() < 0.4) file = fileVersion(next, nowMs);
      for (let peer = 0; peer < held.length; peer++) {
        const prune = (entry: CachedFile) =>
          reload(
            settleTailGroups(
              pruneSuperseded(entry, nowMs, nowMs - RETENTION_MS),
              settledThroughMs[peer]!,
            ),
          );
        const step = (entry: CachedFile): PeerStep => ({
          label: `seed ${seed}, peer ${peer} at ${nowMs}`,
          nowMs,
          held: entry,
          prune,
        });
        const own = held[peer];
        if (next() < 0.3 && own?.mtimeMs !== file.mtimeMs) {
          const read = { ...file, observedAtMs: nowMs };
          const liveKeys = new Set(read.records.map((item) => item.dedupeKey!));
          held[peer] = own === undefined ? read : reload(carrySuperseded(read, own, { liveKeys }));
        }
        if (held[peer] !== undefined && next() < 0.6) {
          const inputs = snapshots.filter(
            (item) => item.writer !== peer && !merged[peer]!.has(item.row),
          );
          for (let index = inputs.length - 1; index > 0; index--) {
            const other = Math.floor(next() * (index + 1));
            [inputs[index], inputs[other]] = [inputs[other]!, inputs[index]!];
          }
          for (const input of inputs) {
            merged[peer]!.add(input.row);
            visits.merge?.(step(held[peer]!), input.row);
            held[peer] = merge(held[peer]!, input.row);
          }
        }
        if (held[peer] !== undefined && next() < 0.25) {
          held[peer] = prune(held[peer]!);
          if (next() < 0.3) {
            snapshots = snapshots.filter(
              (item) => item.writer !== peer && !merged[peer]!.has(item.row),
            );
            if (snapshots.length === 0) settledThroughMs[peer] = nowMs - RETENTION_MS;
          }
          snapshots.push({ writer: peer, row: held[peer]! });
          written.push(held[peer]!);
        }
        const current = held[peer];
        if (current === undefined) continue;
        if (written.length > 0 && next() < 0.3)
          visits.stale?.(step(current), written[Math.floor(next() * written.length)]!);
        visits.row?.(step(current));
      }
    }
  }

  it("saves the same row whichever order peers merge and prune, for every saved field", () => {
    for (let seed = 1; seed <= 6; seed++) {
      runPeers(seed, 10 * RETENTION_MS, {
        merge: ({ label, nowMs, held, prune }, input) => {
          const expected = prune(mergeScanEntry(held, input));
          expect(prune(mergeScanEntry(prune(held), input)), label).toEqual(expected);
          expect(prune(mergeScanEntry(input, held)), label).toEqual(expected);
          // Pruning the input first can drop a tail group the held row's live keys still name.
          expect(
            answers(prune(mergeScanEntry(prune(held), prune(input))), nowMs - RETENTION_MS),
            label,
          ).toEqual(answers(expected, nowMs - RETENTION_MS));
        },
        stale: ({ label, nowMs, held, prune }, input) => {
          // An old row's tail can need a read that only the unpruned held row still has (AB#7268).
          expect(
            answers(prune(mergeScanEntry(prune(held), input)), nowMs - RETENTION_MS),
            label,
          ).toEqual(answers(prune(mergeScanEntry(held, input)), nowMs - RETENTION_MS));
        },
        row: ({ label, held }) => {
          expect(merge(held, reload(held)), label).toEqual(held);
          const behindMs = held.observedAtMs - 5;
          const behind = reload(pruneSuperseded(held, behindMs, behindMs - RETENTION_MS));
          expect(merge(behind, reload(behind)), label).toEqual(behind);
        },
      });
    }
  });

  it("keeps saved metadata bounded through a long peer history", () => {
    const largest = { superseded: 0, priorReads: 0, peerTails: 0, peerTailGroups: 0 };
    for (let seed = 1; seed <= 6; seed++) {
      runPeers(seed, 60 * RETENTION_MS, {
        row: ({ label, nowMs, held, prune }) => {
          const saved = prune(held);
          const cutoffMs = nowMs - RETENTION_MS;
          expect(answers(saved, cutoffMs), label).toEqual(
            answers(reload(pruneSuperseded(held, nowMs, cutoffMs)), cutoffMs),
          );
          for (const key of Object.keys(largest) as (keyof typeof largest)[])
            largest[key] = Math.max(largest[key], saved[key]?.length ?? 0);
        },
      });
    }
    const bounds = {
      superseded: KEYS.length * 4,
      priorReads: RETENTION_MS + 1,
      peerTails: RETENTION_MS + 1,
      // One settled proof per group of keys, plus the groups whose next read is recent.
      peerTailGroups: 2 ** KEYS.length + RETENTION_MS,
    };
    for (const key of Object.keys(bounds) as (keyof typeof bounds)[])
      expect(largest[key], key).toBeLessThanOrEqual(bounds[key]);
  });
});

describe("packed usage records", () => {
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
    record({ timestampMs: 1_786_000_200_000, dedupeKey: "msg_5:" }),
  ];
  const KEYED = { ...record(), dedupeKey: "msg_9:" };

  const packableRow = (overrides: Partial<CachedFile> = {}): CachedFile => ({
    size: 300,
    mtimeMs: 1_786_000_400_000,
    observedAtMs: 1_786_000_500_000,
    provider: "claude",
    records: RECORDS,
    tailRecords: [record({ timestampMs: 1_786_000_420_000, dedupeKey: "msg_4:" })],
    malformedRecords: [1_786_000_100_000],
    position: position({ resumeOffset: 280 }),
    priorReads: [1_786_000_000_000],
    ...overrides,
  });

  const saved = (entry: CachedFile) =>
    [...scanCacheDocumentPieces([["/a.jsonl", entry]], {})].join("");
  const manyRecords = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      record({ timestampMs: 1_785_000_000_000 + index, dedupeKey: `msg_${index}:` }),
    );
  const peerCopy = (entry: CachedFile): CachedFile => ({
    ...entry,
    records: entry.records.map((item) => ({ ...item })),
  });

  it("decodes a packed row's records unchanged on first read and keeps them until released", () => {
    const packed = packRecords(packableRow())!;
    const before = packedRecordDecodes();

    expect(packedRecordStats(packed)).toEqual({ count: 4, latestMs: 1_786_000_360_000 });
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
    const entry = packableRow();

    expect(saved(packRecords(entry)!)).toBe(saved(entry));
  });

  it("decodes a packed row for a save without keeping its records", () => {
    const packed = packRecords(packableRow())!;
    const before = packedRecordDecodes();

    saved(packed);

    expect(packedRecordDecodes()).toBe(before + 1);
    expect(releaseRecords(packed)).toBe(false);
  });

  it("keeps an idle packed row idle through a merge with an identical peer copy", () => {
    const entry = packableRow();
    const packed = packRecords(entry)!;

    expect(mergeScanEntry(packed, peerCopy(entry))).toBe(packed);
    expect(releaseRecords(packed)).toBe(false);
  });

  it("keeps the records a request decoded through a merge with an identical peer copy", () => {
    const entry = packableRow();
    const packed = packRecords(entry)!;
    expect(packed.records).toEqual(RECORDS);

    expect(mergeScanEntry(packed, peerCopy(entry))).toBe(packed);
    expect(releaseRecords(packed)).toBe(true);
  });

  it("packs a row of as many records as one step packs", () => {
    expect(packRecords(packableRow({ records: manyRecords(MAX_PACKED_RECORDS) }))).toBeDefined();
  });

  it("keeps every other field and turns a spread copy back into a plain row", () => {
    const entry = packableRow();
    const packed = packRecords(entry)!;
    const copy = { ...packed, missingSinceMs: 1_786_000_600_000 };

    expect({ ...packed }).toEqual(entry);
    expect(packedRecordStats(copy)).toBeUndefined();
    expect(packRecords(packed)).toBeUndefined();
    expect(packRecords(copy)).toBeDefined();
  });

  it.each([
    ["no records", packableRow({ records: [] })],
    ["three records", packableRow({ records: RECORDS.slice(0, 3) })],
    [
      "more records than one step packs",
      packableRow({ records: manyRecords(MAX_PACKED_RECORDS + 1) }),
    ],
    [
      "an unresolved service tier",
      packableRow({ records: [...RECORDS, record({ unresolvedServiceTierTurnId: "t" })] }),
    ],
    [
      "an unresolved service tier in its tail",
      packableRow({ tailRecords: [record({ unresolvedServiceTierTurnId: "t" })] }),
    ],
    [
      "another provider's record",
      packableRow({ records: [...RECORDS, record({ provider: "codex" })] }),
    ],
    [
      "a record the saved format cannot carry",
      packableRow({ records: [...RECORDS, record({ timestampMs: NaN })] }),
    ],
    ["superseded records", packableRow({ superseded: [{ record: KEYED, seenMs: 1, sinceMs: 2 }] })],
    ["peer tails", packableRow({ peerTails: [{ record: KEYED, seenMs: 1, size: 10 }] })],
    [
      "peer tail groups",
      packableRow({ peerTailGroups: [{ group: "g", seenMs: 1, size: 10, next: 2 }] }),
    ],
  ])("leaves a row with %s plain", (_case, entry) => {
    expect(packRecords(entry)).toBeUndefined();
  });
});
