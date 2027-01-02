import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  SECRET_VALUE_MAX_LENGTH,
  SecretRequestAnswerInput,
  secretRequestPageUrl,
} from "./secretRequest.ts";

describe("SecretRequestAnswerInput", () => {
  const codec = Schema.toCodecJson(SecretRequestAnswerInput);
  const ids = { threadId: "thread", turnItemId: "item" };
  const answers = (value: string) => [
    { ...ids, answer: { type: "save", secret: value } },
    { ...ids, answer: { type: "save", values: { password: value } } },
  ];

  it.each([" a b ", "\ttab\n", "x".repeat(SECRET_VALUE_MAX_LENGTH)])(
    "carries a typed secret unchanged to the server",
    (value) => {
      for (const answer of answers(value)) {
        const decoded = Schema.decodeSync(codec)(answer);
        expect(decoded).toEqual(answer);
        expect(Schema.encodeSync(codec)(decoded)).toEqual(answer);
      }
    },
  );

  it.each(["", "   ", "x".repeat(SECRET_VALUE_MAX_LENGTH + 1)])(
    "refuses an empty, blank or oversized secret without repeating it",
    (value) => {
      for (const answer of answers(value)) {
        const refusal = Schema.decodeExit(codec)(answer);
        expect(refusal._tag).toBe("Failure");
        expect(JSON.stringify(refusal)).not.toContain("xxx");
      }
    },
  );
});

describe("secretRequestPageUrl", () => {
  it("opens only http and https pages", () => {
    expect(secretRequestPageUrl("https://accounts.google.com/o/oauth2/auth?x=1")?.host).toBe(
      "accounts.google.com",
    );
    expect(secretRequestPageUrl("javascript:alert(1)")).toBeNull();
    expect(secretRequestPageUrl("https://?state=x")).toBeNull();
    expect(secretRequestPageUrl("not a url")).toBeNull();
  });
});
