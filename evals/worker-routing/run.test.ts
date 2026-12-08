// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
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

const runScript = NodePath.join(import.meta.dirname, "run.ts");

it("fails a run whose worker trials all missed their route check", () => {
  const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "routing-no-workers-"));
  try {
    const rows = [1, 2].map((sample) => ({
      caseId: "mechanical",
      sample,
      arm: { id: "fixed", policy: "fixed", context: "fresh" },
      snapshot: "fixture",
      promptSha256: "prompt",
      eligible: true,
      trial: { startedAtMs: 100, endedAtMs: 300, attempts: [] },
      gradeFailure: "assertion failed",
      routeFailure: "No single completed native worker was observed.",
    }));
    NodeFS.writeFileSync(
      NodePath.join(out, "results.ndjson"),
      rows.map((record) => JSON.stringify(record)).join("\n"),
    );
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [runScript, "summarize", "--out", out],
      { encoding: "utf8", windowsHide: true },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("None of the 2 worker trials passed its route check");
    expect(NodeFS.existsSync(NodePath.join(out, "summary.json"))).toBe(true);
  } finally {
    NodeFS.rmSync(out, { recursive: true, force: true });
  }
});

it.skipIf(isWindowsHost)("stops a run before any trial when the Codex sandbox cannot start", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "routing-sandbox-"));
  try {
    const codex = NodePath.join(dir, "codex");
    NodeFS.writeFileSync(
      codex,
      '#!/bin/sh\necho "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [runScript, "run", "--out", NodePath.join(dir, "out"), "--model", "m", "--effort", "e"],
      { encoding: "utf8", env: { ...process.env, CODEX_BIN: codex }, windowsHide: true },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("workspace sandbox cannot start a command here");
    expect(result.stderr).toContain("t3 browser setup");
    expect(result.stderr).not.toContain("`sudo t3 browser setup`");
    expect(result.stderr).toContain("docs/operations/codex-metadata/README.md");
    expect(NodeFS.existsSync(NodePath.join(dir, "out"))).toBe(false);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(isWindowsHost)(
  "probes `codex sandbox -- true` without passing a platform subcommand on current codex-cli",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "routing-sandbox-current-"));
    try {
      const codex = NodePath.join(dir, "codex");
      NodeFS.writeFileSync(
        codex,
        [
          "#!/bin/sh",
          'if [ "$1" = "sandbox" ]; then',
          '  if [ "$2" = "--" ] && [ "$3" = "true" ]; then exit 0; fi',
          '  echo "Failed to execvp $2: No such file or directory (os error 2)" >&2',
          '  echo "note: run with \\`RUST_BACKTRACE=1\\` environment variable to display a backtrace" >&2',
          "  exit 101",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [
          runScript,
          "run",
          "--out",
          NodePath.join(dir, "out"),
          "--model",
          "m",
          "--effort",
          "e",
          "--case",
          "mechanical",
        ],
        { encoding: "utf8", env: { ...process.env, CODEX_BIN: codex }, windowsHide: true },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toContain("workspace sandbox cannot start a command here");
      expect(result.stderr).toContain(
        "Could not read an existing native ChatGPT subscription login",
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(isWindowsHost)(
  "falls back to `codex sandbox <platform> -- true` on legacy codex-cli",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "routing-sandbox-legacy-"));
    try {
      const codex = NodePath.join(dir, "codex");
      NodeFS.writeFileSync(
        codex,
        [
          "#!/bin/sh",
          'if [ "$1" = "sandbox" ]; then',
          '  if [ "$2" = "linux" ] || [ "$2" = "macos" ]; then exit 0; fi',
          "  echo \"error: unrecognized subcommand 'true'\" >&2",
          "  exit 2",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [
          runScript,
          "run",
          "--out",
          NodePath.join(dir, "out"),
          "--model",
          "m",
          "--effort",
          "e",
          "--case",
          "mechanical",
        ],
        { encoding: "utf8", env: { ...process.env, CODEX_BIN: codex }, windowsHide: true },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toContain("workspace sandbox cannot start a command here");
      expect(result.stderr).toContain(
        "Could not read an existing native ChatGPT subscription login",
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);
