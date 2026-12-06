import { ProviderDriverKind, type ServerProviderUsageWindow } from "@t3tools/contracts";
import { collectLimitPools, type LimitAccount } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { findLimitMatrixCell, limitMatrix, type LimitMatrixCell } from "./usageLimitMatrix.ts";

const checkedAt = "2026-10-25T16:00:00.000Z";
const now = Date.parse(checkedAt);
const claude = ProviderDriverKind.make("claudeAgent");

function session(usedPercent: number): ServerProviderUsageWindow {
  return { id: "five_hour", kind: "session", label: "Session", usedPercent };
}

function weekly(usedPercent: number): ServerProviderUsageWindow {
  return { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent };
}

function model(family: string, usedPercent: number): ServerProviderUsageWindow {
  return {
    id: `seven_day_${family}`,
    kind: "weekly",
    label: `Weekly · ${family}`,
    usedPercent,
  };
}

function monthly(usedPercent: number): ServerProviderUsageWindow {
  return { id: "monthly_spend", kind: "monthly", label: "Monthly", usedPercent };
}

function account(
  name: string,
  windows: readonly ServerProviderUsageWindow[],
  limits: Partial<LimitAccount["limits"]> = {},
): LimitAccount {
  return {
    key: name,
    driver: claude,
    displayName: name,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    offline: false,
    redeem: null,
    limits: { checkedAt, windows, ...limits },
  };
}

function matrix(...accounts: readonly LimitAccount[]) {
  return limitMatrix(collectLimitPools(accounts, now)[0]!);
}

function shown(cell: LimitMatrixCell) {
  if (cell.kind !== "reading") return cell.kind;
  return [cell.reading, ...cell.others].map(
    ({ window, member }) => `${window.id} ${member.window.usedPercent}`,
  );
}

describe("limitMatrix", () => {
  it("lists the account closest to running out first", () => {
    const { rows } = matrix(
      account("Alpha", [session(10), weekly(20)]),
      account("Beta", [session(90), weekly(5)]),
      account("Gamma", [session(30), weekly(60)]),
    );

    expect(rows.map((row) => row.account.key)).toEqual(["Beta", "Gamma", "Alpha"]);
  });

  it("keeps name order between equally tight accounts and puts those without a reading last", () => {
    const { rows } = matrix(
      account("Delta", [session(40)]),
      account("Alpha", []),
      account("Charlie", [session(40)]),
    );

    expect(rows.map((row) => row.account.key)).toEqual(["Charlie", "Delta", "Alpha"]);
  });

  it("ranks by a spending cap only when an account has no session or weekly window", () => {
    const { rows } = matrix(
      account("Alpha", [session(50), monthly(99)]),
      account("Beta", [session(60)]),
      account("Gamma", [monthly(80)]),
    );

    expect(rows.map((row) => row.account.key)).toEqual(["Gamma", "Beta", "Alpha"]);
  });

  it("folds per-model windows into one last column that shows each account's tightest", () => {
    const { columns, rows } = matrix(
      account("Alpha", [session(10), weekly(20), model("fable", 30), model("opus", 70)]),
      account("Beta", [session(5), weekly(5), model("fable", 4)]),
    );

    expect(columns.map((column) => column.key)).toEqual([
      "session:five_hour",
      "weekly:seven_day",
      "models",
    ]);
    expect(rows.map((row) => shown(row.cells[2]!))).toEqual([
      ["seven_day_opus 70", "seven_day_fable 30"],
      ["seven_day_fable 4"],
    ]);
  });

  it("keeps a lone per-model window under its own name", () => {
    const { columns } = matrix(account("Alpha", [session(10), model("opus", 70)]));

    expect(columns.map((column) => column.key)).toEqual([
      "session:five_hour",
      "weekly:seven_day_opus",
    ]);
  });

  it("marks a missing reading apart from a $0 spending cap", () => {
    const { rows } = matrix(
      account("Alpha", [monthly(10)]),
      account("Beta", [session(50)], { zeroSpendCap: true }),
    );

    expect(rows.map((row) => [row.account.key, ...row.cells.map(shown)])).toEqual([
      ["Beta", ["five_hour 50"], "zeroSpendCap"],
      ["Alpha", "none", ["monthly_spend 10"]],
    ]);
  });

  it("needs a credits column once any account reports reset credits, even none left", () => {
    expect(matrix(account("Alpha", [session(1)])).showsCredits).toBe(false);
    expect(
      matrix(
        account("Alpha", [session(1)]),
        account("Beta", [session(1)], { resetCredits: { availableCount: 0 } }),
      ).showsCredits,
    ).toBe(true);
  });
});

describe("findLimitMatrixCell", () => {
  it("follows a folded cell to its new tightest model and drops a cell that stops reporting", () => {
    const first = matrix(account("Alpha", [model("fable", 30), model("opus", 70)]));
    const next = matrix(account("Alpha", [model("fable", 80), model("opus", 70)]));
    const gone = matrix(account("Alpha", [session(10)]));
    const find = (current: typeof first) =>
      findLimitMatrixCell([current], claude, "Alpha", "models");

    expect(find(first)?.cell.reading.window.id).toBe("seven_day_opus");
    expect(find(next)?.cell.reading.window.id).toBe("seven_day_fable");
    expect(find(gone)).toBeNull();
    expect(findLimitMatrixCell([first], claude, "Beta", "models")).toBeNull();
  });
});
