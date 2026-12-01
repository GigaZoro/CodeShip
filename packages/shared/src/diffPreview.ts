/** Lines of the first hunk an expanded edit row shows before "Open diff". */
export const DIFF_PREVIEW_MAX_LINES = 40;

/** Ends text the server cut to its transport limit, as stored and as sent. */
export const TRANSPORT_TRUNCATION_MARKER = "\n… output truncated for transport";

export type DiffPreviewRow =
  | { readonly kind: "hunk"; readonly text: string }
  | { readonly kind: "add" | "delete" | "context"; readonly text: string }
  | { readonly kind: "more" };

interface DiffPreviewSource {
  readonly diffStr?: string | undefined;
  readonly changes?: ReadonlyArray<{ readonly operation: string }> | undefined;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

// The wire projection runs this for every edit, so it reads only the lines the preview needs.
function* linesOf(text: string): Generator<string> {
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    if (end === -1) {
      yield text.slice(start);
      return;
    }
    yield text.slice(start, end);
    start = end + 1;
  }
}

function hunkRows(header: string, lines: Iterator<string>): DiffPreviewRow[] {
  const counts = HUNK_HEADER.exec(header);
  let oldLeft = counts ? Number(counts[1] ?? 1) : Infinity;
  let newLeft = counts ? Number(counts[2] ?? 1) : Infinity;
  const rows: DiffPreviewRow[] = [{ kind: "hunk", text: header }];
  let next = lines.next();
  for (; !next.done && (oldLeft > 0 || newLeft > 0); next = lines.next()) {
    const line = next.value;
    if (line.startsWith("\\")) continue;
    // Editors that trim trailing whitespace write an empty context line as "".
    const prefix = line === "" ? " " : line[0];
    if (prefix !== " " && prefix !== "+" && prefix !== "-") break;
    if (prefix !== "+") oldLeft -= 1;
    if (prefix !== "-") newLeft -= 1;
    if (rows.length > DIFF_PREVIEW_MAX_LINES) return [...rows, { kind: "more" }];
    rows.push({
      kind: prefix === "+" ? "add" : prefix === "-" ? "delete" : "context",
      text: line.slice(1),
    });
  }
  for (; !next.done; next = lines.next()) {
    if (!next.value.startsWith("\\") && next.value.trim() !== "") {
      return [...rows, { kind: "more" }];
    }
  }
  return rows;
}

/**
 * The first hunk of a recorded edit, at most {@link DIFF_PREVIEW_MAX_LINES} lines. The server counts
 * these rows so a collapsed row can reserve the height its expansion will take.
 */
export function fileChangeDiffPreview(item: DiffPreviewSource): ReadonlyArray<DiffPreviewRow> {
  const recorded = item.diffStr;
  const truncated = recorded?.endsWith(TRANSPORT_TRUNCATION_MARKER) === true;
  const text = truncated ? recorded?.slice(0, -TRANSPORT_TRUNCATION_MARKER.length) : recorded;
  if (!text?.trim()) return [];
  const rows = previewRows(text, item.changes?.[0]?.operation);
  return truncated && rows.length > 0 && rows.at(-1)?.kind !== "more"
    ? [...rows, { kind: "more" }]
    : rows;
}

function previewRows(text: string, operation: string | undefined): ReadonlyArray<DiffPreviewRow> {
  const rawContent = operation === "add" || operation === "delete";
  // Providers record an added or deleted file either as a patch or as the file's contents.
  if (!rawContent || text.startsWith("diff --git ") || text.startsWith("--- ")) {
    const lines = linesOf(text);
    for (let next = lines.next(); !next.done; next = lines.next()) {
      if (next.value.startsWith("@@ ")) return hunkRows(next.value, lines);
    }
    if (!rawContent) return [];
  }
  const kind = operation === "add" ? "add" : "delete";
  const rows: DiffPreviewRow[] = [];
  for (const line of linesOf(text)) {
    if (rows.length === DIFF_PREVIEW_MAX_LINES) return [...rows, { kind: "more" }];
    rows.push({ kind, text: line });
  }
  return rows;
}
