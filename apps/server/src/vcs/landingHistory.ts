export interface ListedCommit {
  readonly sha: string;
  readonly tree: string;
  readonly parents: ReadonlyArray<string>;
  /** Author date and email, which a rebase and a cherry-pick keep. */
  readonly author: string;
}

export interface PathChange {
  readonly path: string;
  readonly renamedTo: string | null;
}

export const LISTED_COMMIT_FORMAT = "%H%x09%T%x09%P%x09%at %ae";

export const parseListedCommits = (stdout: string): ReadonlyArray<ListedCommit> =>
  stdout.split("\n").flatMap((line) => {
    const [sha = "", tree = "", parents = "", ...author] = line.split("\t");
    return sha === ""
      ? []
      : [
          {
            sha,
            tree,
            parents: parents.split(" ").filter((parent) => parent !== ""),
            author: author.join("\t"),
          },
        ];
  });

/** Reads `diff-tree --stdin -z --name-status`: each commit's id, then its changes. */
export const parsePathChanges = (
  stdout: string,
): ReadonlyMap<string, ReadonlyArray<PathChange>> => {
  const fields = stdout.split("\0");
  const changes = new Map<string, Array<PathChange>>();
  let current: Array<PathChange> = [];
  for (let at = 0; at < fields.length - 1; at += 1) {
    const field = fields[at]!;
    if (/^[0-9a-f]{40,}$/.test(field)) {
      current = [];
      changes.set(field, current);
      continue;
    }
    at += 1;
    const path = fields[at] ?? "";
    if (field.startsWith("R")) at += 1;
    current.push({ path, renamedTo: field.startsWith("R") ? (fields[at] ?? "") : null });
  }
  return changes;
};

/**
 * The commits the base itself pointed at, oldest first, and which of them brought each commit:
 * a merge brings everything on its other side at once.
 */
export const readFirstParents = (commits: ReadonlyArray<ListedCommit>, tip: string) => {
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const entries: Array<ListedCommit> = [];
  for (let entry = bySha.get(tip); entry; entry = bySha.get(entry.parents[0] ?? ""))
    entries.push(entry);
  entries.reverse();
  const broughtBy = new Map<string, ListedCommit>();
  for (const entry of entries) {
    const pending = [entry];
    for (let commit = pending.pop(); commit !== undefined; commit = pending.pop()) {
      if (broughtBy.has(commit.sha)) continue;
      broughtBy.set(commit.sha, entry);
      for (const parent of commit.parents) {
        const listed = bySha.get(parent);
        if (listed !== undefined) pending.push(listed);
      }
    }
  }
  return { entries, broughtBy };
};

/**
 * The commits that change a file `changedBy` changes, under any name it was given, or that are in
 * `always`.
 */
export const commitsTouching = (input: {
  readonly commits: ReadonlyArray<ListedCommit>;
  readonly changedBy: ListedCommit;
  readonly changes: ReadonlyMap<string, ReadonlyArray<PathChange>>;
  readonly always: ReadonlyArray<ListedCommit | undefined>;
}): ReadonlyArray<ListedCommit> => {
  const changesOf = ({ sha }: ListedCommit) => input.changes.get(sha) ?? [];
  const names = ({ path, renamedTo }: PathChange) =>
    renamedTo === null ? [path] : [path, renamedTo];
  const followed = new Set(changesOf(input.changedBy).flatMap(names));
  return input.commits.filter((commit) => {
    const touched = changesOf(commit)
      .map(names)
      .filter((given) => given.some((name) => followed.has(name)));
    for (const name of touched.flat()) followed.add(name);
    return touched.length > 0 || input.always.includes(commit);
  });
};
