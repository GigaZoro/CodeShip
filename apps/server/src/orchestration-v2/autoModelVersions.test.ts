import { describe, expect, it } from "vite-plus/test";
import { newestInPlace, versionStandings } from "./autoModelVersions.ts";

/** Ids such as `sol6.1`: a family, then its version. A bare word has no version. */
const order = (ids: ReadonlyArray<string>, risky: ReadonlyArray<string> = []) => {
  const standings = versionStandings(
    ids.map((id) => {
      const [, family, version] = /^([a-z]+)([\d.]+)$/.exec(id) ?? [];
      return family === undefined ? null : { family, version: version! };
    }),
  );
  return newestInPlace(
    ids.map((id, index) => ({ id, ...standings[index]! })),
    ({ id }) => Number(risky.includes(id)),
  ).map(({ id }) => id);
};

describe("newestInPlace", () => {
  it.each([
    // The newer versions move up to the older one they replace. No other model moves past another.
    [
      ["sol6.1", "luna6", "sol6.2"],
      ["sol6.2", "sol6.1", "luna6"],
    ],
    [
      ["luna6", "sol6.1", "other", "sol6.2", "sol6.10"],
      ["luna6", "sol6.10", "sol6.2", "sol6.1", "other"],
    ],
    // Nothing is replaced, so nothing moves: the newer one is first, or both are one version.
    [
      ["sol6.2", "luna6", "sol6.1"],
      ["sol6.2", "luna6", "sol6.1"],
    ],
    [
      ["sol6.2", "luna6", "sol6.2"],
      ["sol6.2", "luna6", "sol6.2"],
    ],
    [
      ["one", "sol6.1", "one"],
      ["one", "sol6.1", "one"],
    ],
  ])("orders %j as %j", (from, to) => {
    expect(order(from)).toEqual(to);
  });

  it("leaves a newer version in its own place while the older one is safer", () => {
    const ids = ["sol6.1", "luna6", "sol6.2"];
    expect(order(ids, ["sol6.2"])).toEqual(ids);
    expect(order(ids, ["sol6.1", "sol6.2"])).toEqual(["sol6.2", "sol6.1", "luna6"]);
  });
});
