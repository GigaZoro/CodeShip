// @effect-diagnostics nodeBuiltinImport:off - the baseline caps are read from git history.
import * as NodeChildProcess from "node:child_process";

import { SIDEBAR_NAV_DESTINATIONS } from "@t3tools/shared/navigationDestinations";
import { describe, expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../../../.github/scripts/git-history.cjs";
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

const LEGACY_CAP_NAMES: Readonly<Record<UiSlotCapKey, string>> = {
  threadDetailsDefaultVisible: "THREAD_DETAILS_DEFAULT_VISIBLE_LIMIT",
  navRailItems: "NAV_RAIL_ITEM_LIMIT",
  composerRestingControls: "COMPOSER_RESTING_CONTROL_LIMIT",
};

function parseUiSlotCaps(source: string): Partial<Record<UiSlotCapKey, number>> {
  const caps: Partial<Record<UiSlotCapKey, number>> = {};
  for (const key of Object.keys(UI_SLOT_CAPS) as Array<UiSlotCapKey>) {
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
  if (input.baselineCap !== null && input.cap > input.baselineCap) {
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

function readBaselineCaps(): Partial<Record<UiSlotCapKey, number>> {
  const baseRef =
    runGit(["merge-base", "HEAD", "origin/main"]) ?? runGit(["merge-base", "HEAD", "main"]);
  if (!baseRef) return {};
  const source = runGit(["show", `${baseRef}:apps/web/src/uiSlotLimits.test.ts`]);
  return source === null ? {} : parseUiSlotCaps(source);
}

describe("UI slot ratcheting caps", () => {
  const baselineCaps = readBaselineCaps();

  it("thread details default-visible count matches its ratcheted cap", () => {
    const actual = THREAD_DETAILS_ITEMS.filter((item) => item.defaultVisible).length;
    expect(
      checkUiSlotRatchet({
        name: "threadDetailsDefaultVisible",
        actual,
        cap: UI_SLOT_CAPS.threadDetailsDefaultVisible,
        baselineCap: baselineCaps.threadDetailsDefaultVisible ?? null,
      }),
    ).toEqual([]);
  });

  it("nav rail count matches its ratcheted cap", () => {
    expect(
      checkUiSlotRatchet({
        name: "navRailItems",
        actual: SIDEBAR_NAV_DESTINATIONS.length,
        cap: UI_SLOT_CAPS.navRailItems,
        baselineCap: baselineCaps.navRailItems ?? null,
      }),
    ).toEqual([]);
  });

  it("composer resting control count matches its ratcheted cap", () => {
    expect(
      checkUiSlotRatchet({
        name: "composerRestingControls",
        actual: COMPOSER_RESTING_CONTROLS.length,
        cap: UI_SLOT_CAPS.composerRestingControls,
        baselineCap: baselineCaps.composerRestingControls ?? null,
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

  it("fails when a cap is raised above the baseline", () => {
    expect(
      checkUiSlotRatchet({
        name: "composerRestingControls",
        actual: 2,
        cap: 2,
        baselineCap: 1,
      }),
    ).toEqual([
      "composerRestingControls: cap (2) rose above baseline (1). UI slot caps may only go down.",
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
});
