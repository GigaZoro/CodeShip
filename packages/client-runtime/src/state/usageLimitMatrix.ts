import {
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  usageWindowScope,
} from "@t3tools/shared/usageLimits";

/** One window, or every per-model window folded together so they cost one column. */
export type LimitMatrixColumn =
  | { readonly kind: "window"; readonly key: string; readonly window: LimitPoolWindow }
  | {
      readonly kind: "models";
      readonly key: "models";
      readonly windows: readonly LimitPoolWindow[];
    };

export interface LimitMatrixReading {
  readonly window: LimitPoolWindow;
  readonly member: LimitPoolMember;
}

export type LimitMatrixCell =
  | {
      readonly kind: "reading";
      readonly reading: LimitMatrixReading;
      /** The account's other readings folded into this cell, tightest first. */
      readonly others: readonly LimitMatrixReading[];
    }
  | { readonly kind: "zeroSpendCap" }
  | { readonly kind: "none" };

export interface LimitMatrixRow {
  readonly account: LimitAccount;
  /** One cell per column, in column order. */
  readonly cells: readonly LimitMatrixCell[];
}

/** One provider's limits as accounts by windows. */
export interface LimitMatrix {
  readonly pool: LimitPool;
  readonly columns: readonly LimitMatrixColumn[];
  /** The account closest to running out first. */
  readonly rows: readonly LimitMatrixRow[];
  /** Whether any account reports reset credits, so they need a column. */
  readonly showsCredits: boolean;
}

function isModelWindow(driver: LimitPool["driver"], window: LimitPoolWindow): boolean {
  return window.members.every(({ window }) => usageWindowScope(driver, window) === "model");
}

function matrixColumns(
  driver: LimitPool["driver"],
  windows: readonly LimitPoolWindow[],
): readonly LimitMatrixColumn[] {
  const models = windows.filter((window) => isModelWindow(driver, window));
  // A single per-model window is clearer under its own name than folded.
  const folded = new Set(models.length > 1 ? models : []);
  const columns: LimitMatrixColumn[] = windows
    .filter((window) => !folded.has(window))
    .map((window) => ({ kind: "window", key: `${window.kind}:${window.id}`, window }));
  if (folded.size > 0) columns.push({ kind: "models", key: "models", windows: models });
  return columns;
}

function accountReadings(
  windows: readonly LimitPoolWindow[],
  account: LimitAccount,
): readonly LimitMatrixReading[] {
  return windows.flatMap((window) => {
    const member = window.members.find((member) => member.account.key === account.key);
    return member ? [{ window, member }] : [];
  });
}

function matrixCell(column: LimitMatrixColumn, account: LimitAccount): LimitMatrixCell {
  const windows = column.kind === "window" ? [column.window] : column.windows;
  // The sort is stable, so equally tight readings keep the window order.
  const [reading, ...others] = [...accountReadings(windows, account)].sort(
    (left, right) => right.member.window.usedPercent - left.member.window.usedPercent,
  );
  if (reading) return { kind: "reading", reading, others };
  return column.kind === "window" && column.window.kind === "monthly" && account.limits.zeroSpendCap
    ? { kind: "zeroSpendCap" }
    : { kind: "none" };
}

// Session and weekly allowances gate work, so another window ranks an account only without them.
function tightestUsedPercent(windows: readonly LimitPoolWindow[], account: LimitAccount): number {
  const readings = accountReadings(windows, account);
  const gating = readings.filter(
    ({ window }) => window.kind === "session" || window.kind === "weekly",
  );
  return Math.max(
    -Infinity,
    ...(gating.length > 0 ? gating : readings).map(({ member }) => member.window.usedPercent),
  );
}

export function limitMatrix(pool: LimitPool): LimitMatrix {
  const windows = displayLimitWindows(pool);
  const columns = matrixColumns(pool.driver, windows);
  const rows = pool.accounts
    .map((account) => ({ account, used: tightestUsedPercent(windows, account) }))
    // The sort is stable, so equal accounts keep the pool's name order.
    .sort((left, right) => (left.used === right.used ? 0 : right.used - left.used))
    .map(({ account }) => ({
      account,
      cells: columns.map((column) => matrixCell(column, account)),
    }));
  return {
    pool,
    columns,
    rows,
    showsCredits: pool.accounts.some((account) => account.limits.resetCredits !== undefined),
  };
}

/** The reading a cell shows now, or null once its account, column or reading is gone. */
export function findLimitMatrixCell(
  matrices: readonly LimitMatrix[],
  driver: LimitPool["driver"],
  accountKey: string,
  columnKey: string,
) {
  const matrix = matrices.find((matrix) => matrix.pool.driver === driver);
  const index = matrix?.columns.findIndex((column) => column.key === columnKey) ?? -1;
  const row = matrix?.rows.find((row) => row.account.key === accountKey);
  const cell = row?.cells[index];
  return row && cell?.kind === "reading" ? { account: row.account, cell } : null;
}
