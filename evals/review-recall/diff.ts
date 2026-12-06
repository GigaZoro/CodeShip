export interface DiffLine {
  readonly kind: " " | "+" | "-";
  /** The line's number in the post-change file; removed lines have none. */
  readonly newLine?: number;
  readonly text: string;
}

export interface DiffHunk {
  readonly header: string;
  readonly lines: ReadonlyArray<DiffLine>;
}

export interface DiffFile {
  /** The post-change path, or the removed path of a deleted file. */
  readonly path: string;
  readonly hunks: ReadonlyArray<DiffHunk>;
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Reads a `git diff` unified diff and refuses one whose hunks do not match their headers. */
export function parseDiff(text: string): ReadonlyArray<DiffFile> {
  const rows = text.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n");
  const files: Array<{ path: string; hunks: DiffHunk[] }> = [];
  let index = 0;
  const fail = (reason: string): never => {
    throw new Error(`Invalid diff at line ${index + 1}: ${reason}`);
  };
  while (index < rows.length) {
    const row = rows[index]!;
    const start = /^diff --git a\/(.+) b\/(.+)$/.exec(row);
    if (start) {
      files.push({ path: start[2]!, hunks: [] });
      index += 1;
      continue;
    }
    const file = files.at(-1) ?? fail("expected a diff --git header.");
    const header = HUNK.exec(row);
    if (!header) {
      if (
        file.hunks.length === 0 &&
        /^(index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode )/.test(row)
      ) {
        index += 1;
        continue;
      }
      fail("unexpected line.");
    }
    let oldLeft = header![1] === undefined ? 1 : Number(header![1]);
    let newLine = Number(header![2]);
    let newLeft = header![3] === undefined ? 1 : Number(header![3]);
    const lines: DiffLine[] = [];
    index += 1;
    while (oldLeft > 0 || newLeft > 0) {
      const body = rows[index] ?? fail("the hunk ends early.");
      if (body.startsWith("\\")) {
        index += 1;
        continue;
      }
      const kind = body === "" ? " " : body[0];
      if (kind !== " " && kind !== "+" && kind !== "-") fail("not a hunk line.");
      if (kind !== "+") oldLeft -= 1;
      if (kind !== "-") newLeft -= 1;
      if (oldLeft < 0 || newLeft < 0) fail("the hunk is longer than its header.");
      lines.push({
        kind: kind as DiffLine["kind"],
        ...(kind === "-" ? {} : { newLine: newLine++ }),
        text: body.slice(1),
      });
      index += 1;
    }
    while (rows[index]?.startsWith("\\")) index += 1;
    file.hunks.push({ header: row, lines });
  }
  if (files.length === 0) fail("no files.");
  return files;
}

/** The diff with each post-change line numbered, so a reviewer need not count from hunk headers. */
export function numberedDiff(files: ReadonlyArray<DiffFile>): string {
  return files
    .map((file) =>
      [
        `diff --git a/${file.path} b/${file.path}`,
        ...file.hunks.flatMap((hunk) => [
          hunk.header,
          ...hunk.lines.map(
            (line) => `${String(line.newLine ?? "").padStart(6)} ${line.kind}${line.text}`,
          ),
        ]),
      ].join("\n"),
    )
    .join("\n");
}
