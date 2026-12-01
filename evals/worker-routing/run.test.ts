// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

it("counts eligible transport failures in the offline verification denominator", () => {
  const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "routing-summary-"));
  try {
    const row = {
      caseId: "mechanical",
      arm: { id: "inline", policy: "inline", context: "fresh" },
      snapshot: "fixture",
      promptSha256: "prompt",
    };
    const rows = [
      {
        ...row,
        sample: 1,
        eligible: true,
        trial: { startedAtMs: 100, endedAtMs: 300, attempts: [] },
        gradeFailure: null,
        routeFailure: null,
      },
      { ...row, sample: 2, eligible: true, unavailable: "Transport closed." },
      { ...row, sample: 3, eligible: false, unavailable: "No included usage." },
      { ...row, sample: 4, unavailable: "Legacy row without preflight state." },
    ];
    NodeFS.writeFileSync(
      NodePath.join(out, "results.ndjson"),
      rows.map((record) => JSON.stringify(record)).join("\n"),
    );
    NodeChildProcess.execFileSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "run.ts"), "summarize", "--out", out],
      { windowsHide: true },
    );
    const report: { arms: ReadonlyArray<{ id: string }> } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(out, "summary.json"), "utf8"),
    );
    expect(report.arms.find(({ id }) => id === "inline")).toMatchObject({
      recorded: 4,
      eligible: 3,
      ineligible: 1,
      verificationUnknown: 2,
      eligibilityUnknown: 1,
      accounting: { totals: { originalRequests: 3, verified: 1, firstPassUnknown: 3 } },
    });
  } finally {
    NodeFS.rmSync(out, { recursive: true, force: true });
  }
});
