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

// What `git revert` writes, with `--reference` too. Undoing a merge also names the side that stays.
const ID = String.raw`([0-9a-f]{7,64})(?: \([^\n]*\d{4}-\d{2}-\d{2}\))?`;
const REVERTED = new RegExp(
  String.raw`\bThis reverts commit ${ID}(?:, reversing\s+changes made to ${ID})?`,
  "g",
);

// One spelling for each title: a forge adds pull request numbers, some projects write `revert: "x"`,
// and Git calls the revert of `Revert "x"` `Reapply "x"`.
const titleOf = (message: string) =>
  message
    .split("\n", 1)[0]!
    .replaceAll(/ \(#\d+\)/g, "")
    .replace(/^revert:? "(.*)"$/i, 'Revert "$1"')
    .replace(/^Reapply "(.*)"$/, 'Revert "Revert "$1""');

/** Finds the `copies` in `history` (parents first) whose work no revert took back after they landed. */
export const findStandingCopies = (
  history: ReadonlyArray<ListedCommit>,
  copies: ReadonlyArray<LandedCopy>,
): ReadonlyArray<LandedCopy> => {
  const bySha = new Map(history.map((commit) => [commit.sha, commit]));
  const upTo = (sha: string | undefined) => {
    const reached = new Set<string>();
    const pending = [sha];
    while (pending.length > 0) {
      const commit = bySha.get(pending.pop() ?? "");
      if (commit === undefined || reached.has(commit.sha)) continue;
      reached.add(commit.sha);
      pending.push(...commit.parents);
    }
    return reached;
  };
  const named = (name: string) => history.find(({ sha }) => sha.startsWith(name));
  const titles = history.map(({ message }) => titleOf(message));

  // What a revert removed, one set for each commit it names.
  const removedBy = (message: string, at: number) => {
    const byId = [...message.matchAll(REVERTED)].flatMap(([, name = "", kept]) => {
      const undone = named(name);
      if (undone !== undefined)
        return [
          upTo(undone.sha).difference(
            upTo(kept === undefined ? undone.parents[0] : named(kept)?.sha),
          ),
        ];
      const landed = copies.filter(({ commit }) => commit.sha.startsWith(name));
      return landed.length === 0 ? [] : [new Set(landed.map(({ copy }) => copy.sha))];
    });
    if (byId.length > 0) return byId.map((removed) => ({ removed, isGuess: false }));
    // A squash drops the id, and a rebase leaves it naming a commit the base never got.
    const title = /^Revert "(.*)"$/.exec(titles[at]!)?.[1];
    if (title === undefined) return [];
    const reverted = titleOf(title);
    const removed = history.slice(0, at).filter((_, i) => titles[i] === reverted);
    return [{ removed: new Set(removed.map(({ sha }) => sha)), isGuess: true }];
  };
  // A revert the branch made itself landed with the rest of its work.
  const own = new Set(copies.map(({ copy }) => copy.sha));
  const reverts = history.flatMap(({ sha, message }, at) =>
    own.has(sha) ? [] : removedBy(message, at).map((undone) => ({ sha, ...undone })),
  );
  // Other commits can share a title, so a match by title may keep work counted but never clears it.
  const isUndone = (sha: string) =>
    reverts.some(({ removed, isGuess }) => !isGuess && removed.has(sha));
  // Reverting a copy takes its work back, reverting that revert restores it, and so on.
  const takingBack = (commit: ListedCommit) => {
    const present = new Set(copies.flatMap((it) => (it.commit === commit ? [it.copy.sha] : [])));
    const absent = new Set<string>();
    return reverts.filter(({ sha, removed }) => {
      const takesBack = !removed.isDisjointFrom(present);
      if (!removed.isDisjointFrom(absent)) present.add(sha);
      if (takesBack) absent.add(sha);
      return takesBack;
    });
  };
  const landed = new Set(copies.map(({ commit }) => commit));
  const against = new Map(
    Array.from(landed, (commit) => [
      commit,
      takingBack(commit).filter(({ sha }) => !isUndone(sha)),
    ]),
  );
  return copies.filter(({ commit, copy }) => {
    const before = upTo(copy.sha);
    return against.get(commit)!.every(({ sha }) => before.has(sha));
  });
};
