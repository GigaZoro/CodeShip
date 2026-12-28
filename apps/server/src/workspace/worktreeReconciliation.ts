// Cursor work gets a separate allowance so a busy checkout cannot starve older work.
const limit = 8;

export function urgentWorktreeBatch<
  T extends {
    readonly thread: { readonly id: string };
    readonly members?: ReadonlyArray<{ readonly id: string }>;
  },
>(rows: readonly T[], urgent: Set<string>) {
  const indexed = new Map<string, T>();
  for (const row of rows) {
    indexed.set(row.thread.id, row);
    for (const member of row.members ?? []) {
      indexed.set(member.id, row);
    }
  }
  const recent: T[] = [];
  const seen = new Set<T>();
  for (const id of urgent) {
    urgent.delete(id);
    const row = indexed.get(id);
    if (row && !seen.has(row)) {
      seen.add(row);
      recent.push(row);
    }
    if (recent.length === limit) break;
  }
  return recent;
}

export function nextWorktreeBatch<
  T extends {
    readonly thread: { readonly id: string };
    readonly members?: ReadonlyArray<{ readonly id: string }>;
  },
>(rows: readonly T[], after: string, urgent: Set<string>) {
  const sorted = rows.toSorted((a, b) =>
    a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : 0,
  );
  const offset = Math.max(
    0,
    sorted.findIndex(({ thread }) => thread.id > after),
  );
  const page = sorted.slice(offset, offset + limit);
  return {
    items: [...new Set([...urgentWorktreeBatch(rows, urgent), ...page])],
    cursor: page.at(-1)?.thread.id ?? "",
  };
}
