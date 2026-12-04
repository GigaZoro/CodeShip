import { describe, expect, it } from "vite-plus/test";
import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { parseLog, renderCsv, replayCommit, summarize } from "./mobile-share-replay.ts";

const packages = readWorkspace();

describe("mobile-share-replay", () => {
  it("classifies why a commit pulls mobile in", () => {
    expect(replayCommit("a", ["apps/mobile/src/x.ts"], packages)).toMatchObject({
      mobile: true,
      reason: "direct apps/mobile edit",
    });
    expect(replayCommit("b", ["packages/contracts/src/x.ts"], packages)).toMatchObject({
      mobile: true,
      reason: "dependency via @t3tools/contracts",
    });
    expect(replayCommit("c", ["apps/mobile/deps/x/index.js"], packages).reason).toBe(
      "apps/mobile/deps (runs everything)",
    );
    expect(replayCommit("d", ["scripts/lib/x.ts"], packages).reason).toBe(
      "scripts/lib (extra owner)",
    );
  });

  it("leaves mobile out of server-only and docs-only commits", () => {
    expect(replayCommit("e", ["docs/x.md"], packages).mobile).toBe(false);
    expect(replayCommit("f", ["apps/web/src/x.ts"], packages).mobile).toBe(false);
  });

  it("parses git log output and reports the share", () => {
    const rows = parseLog("\0c1\napps/mobile/a.ts\n\n\0c2\ndocs/a.md\n").map(({ commit, files }) =>
      replayCommit(commit, files, packages),
    );
    expect(rows.map((row) => row.mobile)).toEqual([true, false]);
    expect(summarize(rows)).toContain("pulling @t3tools/mobile in: 1 (50.0%)");
    expect(renderCsv(rows).split("\n")[0]).toBe("commit,mobile,affected,reason");
  });
});
