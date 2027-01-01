import { describe, expect, it } from "vite-plus/test";

import { causedBy, findCause } from "./errorCause.ts";

describe("findCause", () => {
  const origin = { code: "EAGAIN" };
  const wrapped = new Error("outer", { cause: new Error("inner", { cause: origin }) });
  const hasCode = (cause: object): cause is typeof origin => "code" in cause;

  it("returns what caused an error, however many steps wrapped it", () => {
    expect(findCause(origin, hasCode)).toBe(origin);
    expect(findCause(wrapped, hasCode)).toBe(origin);
    expect(causedBy(wrapped, hasCode)).toBe(true);
  });

  it("finds nothing in an unrelated error, a plain value or a loop", () => {
    const loop: { cause?: unknown } = {};
    loop.cause = { cause: loop };
    for (const error of [new Error("other"), "EAGAIN", undefined, loop]) {
      expect(findCause(error, hasCode)).toBeUndefined();
      expect(causedBy(error, hasCode)).toBe(false);
    }
  });
});
