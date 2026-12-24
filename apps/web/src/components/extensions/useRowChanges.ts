import { useState } from "react";

interface RowList {
  readonly isPending: boolean;
}

/**
 * The rows a change is running on. A row stays busy after its change succeeds until the list has
 * been read again: until then it still shows its old state, whose actions no longer apply.
 */
export function useRowChanges(list: RowList) {
  const [rows, setRows] = useState<ReadonlyMap<string, "changing" | "reading">>(new Map());
  if (!list.isPending && [...rows.values()].includes("reading")) {
    setRows(new Map([...rows].filter(([, step]) => step !== "reading")));
  }

  /** `reread` starts the new read; commands settle with a result, so a failed row clears. */
  const change = async <A extends { readonly _tag: string }>(
    row: string,
    run: () => Promise<A>,
    reread: () => void,
  ) => {
    setRows((current) => new Map(current).set(row, "changing"));
    const outcome = await run();
    const succeeded = outcome._tag === "Success";
    if (succeeded) reread();
    setRows((current) => {
      const next = new Map(current);
      if (succeeded) next.set(row, "reading");
      else next.delete(row);
      return next;
    });
    return outcome;
  };

  return { isBusy: (row: string) => rows.has(row), change };
}
