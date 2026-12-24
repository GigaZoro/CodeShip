export interface ListedCommit {
  readonly sha: string;
  readonly tree: string;
  readonly parents: ReadonlyArray<string>;
  /** Author date and email, which a rebase and a cherry-pick keep. */
  readonly author: string;
  readonly message: string;
}

export const LISTED_COMMIT_FORMAT = "%H%n%T%n%P%n%at %ae%n%B%x00";

export const parseListedCommits = (stdout: string): ReadonlyArray<ListedCommit> =>
  stdout.split("\0").flatMap((record) => {
    const [sha = "", tree = "", parents = "", author = "", ...message] = record
      .replace(/^\n/, "")
      .split("\n");
    return sha === ""
      ? []
      : [
          {
            sha,
            tree,
            parents: parents.split(" ").filter((parent) => parent !== ""),
            author,
            message: message.join("\n"),
          },
        ];
  });

/** A base commit whose tree is exactly what replaying one of the branch's commits on its parent gives. */
interface LandedCopy {
  readonly commit: ListedCommit;
  readonly copy: ListedCommit;
}

// Forges add pull request numbers, and Git calls the revert of `Revert "x"` `Reapply "x"`.
const plain = (text: string) =>
  text
    .replaceAll(/ \(#\d+\)/g, "")
    .replaceAll('Reapply "', 'Revert "Revert "')
    .replaceAll(/"+/g, '"');
const quotedTitleOf = (message: string) => plain(`"${message.split("\n", 1)[0]!}"`);
const KEPT_SIDE = /\breversing\s+changes made to ([0-9a-f]{7,64})/g;
const revertLinesOf = (message: string) =>
  plain(message)
    .split("\n")
    .filter((line) => /revert/i.test(line))
    .join("\n");

/**
 * Finds the `copies` (in branch order) that no later commit in `history` (parents first) speaks of
 * reverting. A message cannot prove that reverted work came back, so only landing it again does.
 */
export const findStandingCopies = (
  history: ReadonlyArray<ListedCommit>,
  copies: ReadonlyArray<LandedCopy>,
): ReadonlyArray<LandedCopy> => {
  const bySha = new Map(history.map((commit) => [commit.sha, commit]));
  const upTo = (sha: string) => {
    const reached = new Set<string>();
    const pending = [sha];
    while (pending.length > 0) {
      const commit = bySha.get(pending.pop()!);
      if (commit === undefined || reached.has(commit.sha)) continue;
      reached.add(commit.sha);
      pending.push(...commit.parents);
    }
    return reached;
  };
  // Undoing a merge takes out what it added to the side Git's message says was kept.
  const removedWith = ({ sha, parents }: ListedCommit, message: string) => {
    const keptIds = Array.from(message.matchAll(KEPT_SIDE), ([, id]) => id!);
    const kept = parents.filter((parent) => keptIds.some((id) => parent.startsWith(id)));
    const sides = (kept.length > 0 ? kept : parents).map(upTo);
    return [...upTo(sha)].filter((it) => sides.some((side) => !side.has(it)));
  };
  const reverts = history.flatMap(({ sha, message }) => {
    const text = revertLinesOf(message);
    if (text === "") return [];
    const ids = text.match(/\b[0-9a-f]{7,64}\b/g) ?? [];
    const named = history.filter((commit) => ids.some((id) => commit.sha.startsWith(id)));
    const removed = new Set(named.flatMap((commit) => removedWith(commit, message)));
    return [{ sha, message, text, ids, removed }];
  });
  const commits = Array.from(new Set(copies.map(({ commit }) => commit)));
  return commits.flatMap((commit, at) => {
    // The branch itself reverts this commit in a later one, which landed with the rest of its work.
    const later = new Set(commits.slice(at + 1));
    const own = new Set(copies.flatMap((it) => (later.has(it.commit) ? [it.copy.sha] : [])));
    const landings = copies.filter((it) => it.commit === commit);
    const work: Array<Pick<ListedCommit, "sha" | "message">> = [
      commit,
      ...landings.map(({ copy }) => copy),
    ];
    const against = reverts.filter((revert) => {
      if (own.has(revert.sha)) return false;
      const isOfWork = work.some(
        ({ sha, message }) =>
          revert.removed.has(sha) ||
          revert.ids.some((id) => sha.startsWith(id)) ||
          revert.text.includes(quotedTitleOf(message)),
      );
      // Reverting a later reapply names that commit, and takes the same work back.
      if (isOfWork) work.push(revert);
      return isOfWork;
    });
    if (against.length === 0) return landings;
    return landings.filter(({ copy }) => {
      const before = upTo(copy.sha);
      return against.every(({ sha }) => before.has(sha));
    });
  });
};
