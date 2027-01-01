// @effect-diagnostics nodeBuiltinImport:off - the baseline caps and workflow contracts are read from git/repo files.
// @test-input ../../../.github/workflows/*.yml
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { SIDEBAR_NAV_DESTINATIONS } from "@t3tools/shared/navigationDestinations";
import { describe, expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../../../.github/scripts/git-limits.cjs";
import { COMPOSER_RESTING_CONTROLS } from "./components/chat/composerRunChip";
import { THREAD_DETAILS_ITEMS } from "./components/chat/threadDetailsItems";

// Removal-first (docs/internals/10_web-ui.md, "Claim a slot or remove one"): caps ratchet and may
// only go down. Raising a cap requires the user's explicit agreement, quoted in the change
// description.
const UI_SLOT_CAPS = {
  threadDetailsDefaultVisible: 7,
  // Set from the usage counters (AB#7516): the other destinations are tabs of Work and Fleet.
  navRailItems: 6,
  composerRestingControls: 1,
} as const;

type UiSlotCapKey = keyof typeof UI_SLOT_CAPS;
const UI_SLOT_CAP_KEYS = Object.keys(UI_SLOT_CAPS) as ReadonlyArray<UiSlotCapKey>;

const LEGACY_CAP_NAMES: Readonly<Record<UiSlotCapKey, string>> = {
  threadDetailsDefaultVisible: "THREAD_DETAILS_DEFAULT_VISIBLE_LIMIT",
  navRailItems: "NAV_RAIL_ITEM_LIMIT",
  composerRestingControls: "COMPOSER_RESTING_CONTROL_LIMIT",
};

const ZERO_COMMIT_SHA = /^0+$/;

type GitRunner = (args: ReadonlyArray<string>) => string | null;

type BaselineCapsResult =
  | {
      readonly ok: true;
      readonly baseRef: string;
      readonly caps: Readonly<Record<UiSlotCapKey, number>>;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

function parseUiSlotCaps(source: string): Partial<Record<UiSlotCapKey, number>> {
  const caps: Partial<Record<UiSlotCapKey, number>> = {};
  for (const key of UI_SLOT_CAP_KEYS) {
    const objectMatch = new RegExp(`\\b${key}\\s*:\\s*(\\d+)\\b`).exec(source);
    const legacyMatch = new RegExp(`\\bconst\\s+${LEGACY_CAP_NAMES[key]}\\s*=\\s*(\\d+)\\b`).exec(
      source,
    );
    const raw = objectMatch?.[1] ?? legacyMatch?.[1];
    if (raw !== undefined) caps[key] = Number(raw);
  }
  return caps;
}

function checkUiSlotRatchet(input: {
  readonly name: UiSlotCapKey;
  readonly actual: number;
  readonly cap: number;
  readonly baselineCap: number | null;
}): ReadonlyArray<string> {
  const errors: string[] = [];
  if (input.baselineCap === null) {
    errors.push(
      `${input.name}: missing baseline cap from Git history. The ratchet cannot verify caps without a readable baseline.`,
    );
  } else if (input.cap > input.baselineCap) {
    errors.push(
      `${input.name}: cap (${input.cap}) rose above baseline (${input.baselineCap}). UI slot caps may only go down.`,
    );
  }
  if (input.actual > input.cap) {
    errors.push(
      `${input.name}: count (${input.actual}) exceeds cap (${input.cap}). Propose a removal or merge before adding a slot.`,
    );
  }
  if (input.actual < input.cap) {
    errors.push(
      `${input.name}: count (${input.actual}) is below cap (${input.cap}). Lower the cap to ${input.actual} so the removal ratchets.`,
    );
  }
  return errors;
}

function runGit(args: ReadonlyArray<string>): string | null {
  try {
    return NodeChildProcess.execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: GIT_OUTPUT_MAX_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function readBaselineCaps(
  git: GitRunner = runGit,
  env: Readonly<Record<string, string | undefined>> = process.env,
): BaselineCapsResult {
  const headSha = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!headSha) {
    return {
      ok: false,
      error: "Could not resolve HEAD commit for UI slot cap ratchet.",
    };
  }

  let baseSha: string | null = null;
  for (const rawRef of [env.UI_SLOT_BASELINE_REF, env.BEFORE]) {
    const trimmed = rawRef?.trim();
    if (!trimmed || ZERO_COMMIT_SHA.test(trimmed)) continue;
    const resolved = git(["rev-parse", "--verify", `${trimmed}^{commit}`]);
    if (resolved && resolved !== headSha) {
      baseSha = resolved;
      break;
    }
  }

  if (baseSha === null) {
    const branchCandidates = [
      ...(env.GITHUB_BASE_REF?.trim() ? [`origin/${env.GITHUB_BASE_REF.trim()}`] : []),
      "origin/main",
      "main",
    ];
    for (const ref of branchCandidates) {
      const mergeBase = git(["merge-base", "HEAD", ref]);
      if (mergeBase && mergeBase !== headSha) {
        baseSha = mergeBase;
        break;
      }
    }
  }

  // On CI PR merge commits (fetch-depth: 2) or direct pushes to main, HEAD^1 is the prior main commit.
  if (baseSha === null) {
    baseSha = git(["rev-parse", "--verify", "HEAD^1^{commit}"]);
  }

  if (baseSha === null) {
    return {
      ok: false,
      error:
        "Could not resolve a Git baseline commit for UI slot caps (shallow checkout without origin/main or HEAD^1). Fetch at least fetch-depth: 2 or origin/main.",
    };
  }

  const source = git(["show", `${baseSha}:apps/web/src/uiSlotLimits.test.ts`]);
  if (source === null) {
    return {
      ok: false,
      error: `Could not read apps/web/src/uiSlotLimits.test.ts at baseline commit ${baseSha}.`,
    };
  }

  const parsed = parseUiSlotCaps(source);
  const missing = UI_SLOT_CAP_KEYS.filter((key) => parsed[key] === undefined);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Baseline apps/web/src/uiSlotLimits.test.ts at ${baseSha} is missing parseable UI slot cap(s): ${missing.join(", ")}.`,
    };
  }

  return {
    ok: true,
    baseRef: baseSha,
    caps: parsed as Readonly<Record<UiSlotCapKey, number>>,
  };
}

describe("UI slot ratcheting caps", () => {
  const baseline = readBaselineCaps();

  it("resolves and parses a Git baseline for the cap ratchet", () => {
    expect(baseline.ok, baseline.ok ? undefined : baseline.error).toBe(true);
  });

  it("thread details default-visible count matches its ratcheted cap", () => {
    const actual = THREAD_DETAILS_ITEMS.filter((item) => item.defaultVisible).length;
    expect(
      checkUiSlotRatchet({
        name: "threadDetailsDefaultVisible",
        actual,
        cap: UI_SLOT_CAPS.threadDetailsDefaultVisible,
        baselineCap: baseline.ok ? baseline.caps.threadDetailsDefaultVisible : null,
      }),
    ).toEqual([]);
  });

  it("nav rail count matches its ratcheted cap", () => {
    expect(
      checkUiSlotRatchet({
        name: "navRailItems",
        actual: SIDEBAR_NAV_DESTINATIONS.length,
        cap: UI_SLOT_CAPS.navRailItems,
        baselineCap: baseline.ok ? baseline.caps.navRailItems : null,
      }),
    ).toEqual([]);
  });

  it("composer resting control count matches its ratcheted cap", () => {
    expect(
      checkUiSlotRatchet({
        name: "composerRestingControls",
        actual: COMPOSER_RESTING_CONTROLS.length,
        cap: UI_SLOT_CAPS.composerRestingControls,
        baselineCap: baseline.ok ? baseline.caps.composerRestingControls : null,
      }),
    ).toEqual([]);
  });
});

describe("UI slot ratchet rules", () => {
  it("fails when the live count drops below the cap so removals lower it", () => {
    expect(
      checkUiSlotRatchet({
        name: "composerRestingControls",
        actual: 1,
        cap: 3,
        baselineCap: 3,
      }),
    ).toEqual([
      "composerRestingControls: count (1) is below cap (3). Lower the cap to 1 so the removal ratchets.",
    ]);
  });

  it("fails when the live count exceeds the cap", () => {
    expect(
      checkUiSlotRatchet({
        name: "navRailItems",
        actual: 7,
        cap: 6,
        baselineCap: 6,
      }),
    ).toEqual([
      "navRailItems: count (7) exceeds cap (6). Propose a removal or merge before adding a slot.",
    ]);
  });

  it("fails when a cap is raised above the baseline even if the live count matches it", () => {
    expect(
      checkUiSlotRatchet({
        name: "navRailItems",
        actual: 7,
        cap: 7,
        baselineCap: 6,
      }),
    ).toEqual(["navRailItems: cap (7) rose above baseline (6). UI slot caps may only go down."]);
  });

  it("fails explicitly when the baseline cap is unavailable", () => {
    expect(
      checkUiSlotRatchet({
        name: "navRailItems",
        actual: 7,
        cap: 7,
        baselineCap: null,
      }),
    ).toEqual([
      "navRailItems: missing baseline cap from Git history. The ratchet cannot verify caps without a readable baseline.",
    ]);
  });

  it("passes when a removal lowers both the live count and the cap", () => {
    expect(
      checkUiSlotRatchet({
        name: "composerRestingControls",
        actual: 1,
        cap: 1,
        baselineCap: 3,
      }),
    ).toEqual([]);
  });

  it("fails explicitly on a shallow checkout without origin/main or HEAD^1", () => {
    const shallowGit: GitRunner = (args) =>
      args[0] === "rev-parse" && args[2] === "HEAD^{commit}" ? "head-sha" : null;
    const result = readBaselineCaps(shallowGit, {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("shallow checkout");
    }
  });

  it("falls back to HEAD^1 on CI PR merge commits (fetch-depth: 2) and flags cap raises", () => {
    const ciMergeGit: GitRunner = (args) => {
      if (args[0] === "rev-parse" && args[2] === "HEAD^{commit}") return "merge-head-sha";
      if (args[0] === "rev-parse" && args[2] === "HEAD^1^{commit}") return "main-parent-sha";
      if (args[0] === "show" && args[1] === "main-parent-sha:apps/web/src/uiSlotLimits.test.ts") {
        return `const UI_SLOT_CAPS = { threadDetailsDefaultVisible: 7, navRailItems: 6, composerRestingControls: 1 } as const;`;
      }
      return null;
    };
    const result = readBaselineCaps(ciMergeGit, {});
    expect(result).toEqual({
      ok: true,
      baseRef: "main-parent-sha",
      caps: {
        threadDetailsDefaultVisible: 7,
        navRailItems: 6,
        composerRestingControls: 1,
      },
    });
    if (result.ok) {
      expect(
        checkUiSlotRatchet({
          name: "navRailItems",
          actual: 7,
          cap: 7,
          baselineCap: result.caps.navRailItems,
        }),
      ).toEqual(["navRailItems: cap (7) rose above baseline (6). UI slot caps may only go down."]);
    }
  });

  it("fails explicitly when the baseline file cannot be parsed for every slot cap", () => {
    const corruptBaselineGit: GitRunner = (args) => {
      if (args[0] === "rev-parse" && args[2] === "HEAD^{commit}") return "head-sha";
      if (args[0] === "merge-base" && args[2] === "origin/main") return "base-sha";
      if (args[0] === "show" && args[1] === "base-sha:apps/web/src/uiSlotLimits.test.ts") {
        return "const UI_SLOT_CAPS = { navRailItems: 6 } as const;";
      }
      return null;
    };
    const result = readBaselineCaps(corruptBaselineGit, {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("threadDetailsDefaultVisible");
      expect(result.error).toContain("composerRestingControls");
    }
  });

  it("honors BEFORE env var from push/workflow_dispatch checks before falling back to HEAD^1", () => {
    const windowsCiGit: GitRunner = (args) => {
      if (args[0] === "rev-parse" && args[2] === "HEAD^{commit}") return "head-sha";
      if (args[0] === "rev-parse" && args[2] === "before-sha^{commit}") return "before-sha";
      if (args[0] === "show" && args[1] === "before-sha:apps/web/src/uiSlotLimits.test.ts") {
        return `const UI_SLOT_CAPS = { threadDetailsDefaultVisible: 7, navRailItems: 6, composerRestingControls: 1 } as const;`;
      }
      return null;
    };
    const result = readBaselineCaps(windowsCiGit, { BEFORE: "before-sha" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.baseRef).toBe("before-sha");
    }
  });

  it("parses both object caps and legacy constant limits from git history", () => {
    expect(
      parseUiSlotCaps(`
        const THREAD_DETAILS_DEFAULT_VISIBLE_LIMIT = 7;
        const NAV_RAIL_ITEM_LIMIT = 6;
        const COMPOSER_RESTING_CONTROL_LIMIT = 3;
      `),
    ).toEqual({
      threadDetailsDefaultVisible: 7,
      navRailItems: 6,
      composerRestingControls: 3,
    });

    expect(
      parseUiSlotCaps(`
        const UI_SLOT_CAPS = {
          threadDetailsDefaultVisible: 6,
          navRailItems: 5,
          composerRestingControls: 1,
        } as const;
      `),
    ).toEqual({
      threadDetailsDefaultVisible: 6,
      navRailItems: 5,
      composerRestingControls: 1,
    });
  });

  it("verifies every CI workflow job that runs web tests checks out baseline history", () => {
    const workflowsDir = NodePath.resolve(import.meta.dirname, "../../../.github/workflows");
    const files = NodeFS.readdirSync(workflowsDir).filter((file) => file.endsWith(".yml"));
    const checkedJobs: string[] = [];
    const violations: string[] = [];

    for (const file of files) {
      const content = NodeFS.readFileSync(NodePath.join(workflowsDir, file), "utf8");
      const jobsStart = content.indexOf("\njobs:\n");
      if (jobsStart === -1) continue;
      const jobsSection = content.slice(jobsStart + "\njobs:\n".length);
      const jobBlocks = jobsSection.split(/\n(?= {2}[A-Za-z0-9_-]+:\n)/);

      for (const block of jobBlocks) {
        const jobMatch = /^ {2}([A-Za-z0-9_-]+):/.exec(block);
        if (!jobMatch) continue;
        const jobName = jobMatch[1]!;
        const runsWebTests =
          /--filter\s+["']?@t3tools\/web["']?\s+test\b/.test(block) ||
          /\bvp\s+run\s+check:changed\b/.test(block);
        if (!runsWebTests) continue;

        checkedJobs.push(`${file}:${jobName}`);
        const checkoutStep = /uses:\s*actions\/checkout@[^\n]+[\s\S]*?(?=\n {6}- |\s*$)/.exec(
          block,
        )?.[0];
        const depthMatch = checkoutStep ? /fetch-depth:\s*(\d+)/.exec(checkoutStep) : null;
        const fetchDepth = depthMatch ? Number(depthMatch[1]) : 1;
        if (fetchDepth !== 0 && fetchDepth < 2) {
          violations.push(
            `${file}:${jobName} runs web tests with fetch-depth=${fetchDepth}; set fetch-depth: 2 (or 0) so uiSlotLimits.test.ts has baseline history.`,
          );
        }
      }
    }

    expect(checkedJobs).toEqual(
      expect.arrayContaining([
        "ci.yml:test_web",
        "release.yml:test_web",
        "windows-suite-fork.yml:web",
        "windows-check-fork.yml:check",
      ]),
    );
    expect(violations).toEqual([]);
  });
});
