import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ComposerContextRecord, OrchestrationMessageContext } from "./composerContext.ts";
import { composerContextRecordFixtures } from "./testing/composerContextRecords.ts";

const decodeRecord = Schema.decodeUnknownOption(ComposerContextRecord);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const base = { version: 1, contextId: "ctx_1" } as const;

describe("ComposerContextRecord", () => {
  it("keeps unknown kinds with their payload", () => {
    const decoded = decodeRecord({
      ...base,
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
    expect(Option.getOrThrow(decoded)).toEqual({
      version: 1,
      contextId: "ctx_1",
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
  });

  it("does not let a malformed known kind slide through as unknown", () => {
    expect(Option.isNone(decodeRecord({ ...base, kind: "image", label: "x" }))).toBe(true);
  });

  it("bounds the serialized payload of future context kinds", () => {
    const unknown = { ...base, kind: "future-thing", label: "Future" };
    expect(Option.isSome(decodeRecord({ ...unknown, payload: "x".repeat(63_998) }))).toBe(true);
    expect(Option.isNone(decodeRecord({ ...unknown, payload: "x".repeat(63_999) }))).toBe(true);
    expect(Option.isNone(decodeRecord({ ...unknown, payload: '"'.repeat(32_000) }))).toBe(true);
    expect(
      decodeContext({
        version: 1,
        records: [
          { ...unknown, payload: "x".repeat(64_000) },
          { ...composerContextRecordFixtures.skill, contextId: "ctx_skill" },
        ],
      }).records,
    ).toEqual([{ ...composerContextRecordFixtures.skill, contextId: "ctx_skill" }]);
  });

  it("preserves leading and trailing whitespace in review comment and mention paths", () => {
    const encodeContext = Schema.encodeUnknownSync(Schema.toCodecJson(OrchestrationMessageContext));
    const records = [
      {
        ...composerContextRecordFixtures["review-comment"],
        contextId: "ctx_1",
        sectionId: "file:trailing.txt ",
        filePath: " leading.txt",
      },
      { ...composerContextRecordFixtures.mention, contextId: "ctx_2", path: "trailing.txt " },
    ];

    const decoded = decodeContext({ version: 1, records });

    expect(decoded.records).toEqual(records);
    expect(decodeContext(encodeContext(decoded)).records).toEqual(records);
    expect(
      Option.isNone(
        decodeRecord({ ...composerContextRecordFixtures["review-comment"], filePath: "" }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(decodeRecord({ ...composerContextRecordFixtures.mention, path: "" })),
    ).toBe(true);
  });
});

describe("OrchestrationMessageContext", () => {
  it("rejects aggregate context size even when each record is valid", () => {
    const record = {
      ...composerContextRecordFixtures["preview-annotation"],
      styleChangeDetails: Array.from({ length: 200 }, () => ({
        targetId: "target",
        selector: null,
        property: "content",
        previousValue: "x".repeat(8_000),
        value: "y".repeat(8_000),
      })),
    };
    expect(Option.isSome(decodeRecord(record))).toBe(true);
    expect(() => decodeContext({ version: 1, records: [record] })).not.toThrow();
    expect(() =>
      decodeContext({
        version: 1,
        records: Array.from({ length: 6 }, (_, index) => ({
          ...record,
          contextId: `ctx_${index}`,
        })),
      }),
    ).toThrow();
  });

  it("sends a message without the records the wire cannot carry", () => {
    const encodeOrchestrationMessageContext = Schema.encodeUnknownSync(
      Schema.toCodecJson(OrchestrationMessageContext),
    );

    const wire = encodeOrchestrationMessageContext({
      version: 1,
      records: [
        decodeContext({ version: 1, records: [composerContextRecordFixtures.terminal] }).records[0],
        {
          ...base,
          contextId: "ctx_2",
          kind: "future-kind",
          label: "x",
          payload: { count: Number.NaN },
        },
        {
          ...composerContextRecordFixtures["review-comment"],
          contextId: "ctx_3",
          fenceLanguage: undefined,
        },
        { ...base, contextId: "ctx_4", kind: "future-kind", label: "y", payload: { n: 1n } },
      ],
    });
    expect(decodeContext(wire).records.map((record) => record.contextId)).toEqual(["ctx_1"]);
  });

  it("rejects oversized arrays before dropping malformed records", () => {
    expect(() =>
      decodeContext({ version: 1, records: Array.from({ length: 201 }, () => ({})) }),
    ).toThrow();
  });

  it("drops undecodable records and keeps valid siblings", () => {
    const context = decodeContext({
      version: 1,
      records: [
        composerContextRecordFixtures.skill,
        { version: 1, kind: "image" },
        { ...composerContextRecordFixtures.terminal, contextId: "ctx_2" },
      ],
    });
    expect(context.records.map((record) => record.kind)).toEqual(["skill", "terminal"]);
  });

  it("rejects duplicate normalized context identities", () => {
    expect(() =>
      decodeContext({
        version: 1,
        records: [
          composerContextRecordFixtures.skill,
          { ...composerContextRecordFixtures.terminal, contextId: " ctx_1 " },
        ],
      }),
    ).toThrow();
  });
});
