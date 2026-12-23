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

// What `git revert` writes. Undoing a merge also names the side that stays.
const REVERTED =
  /\bThis reverts commit ([0-9a-f]{7,64})(?:, reversing\s+changes made to ([0-9a-f]{7,64}))?/g;

/**
 * Finds which copies of one commit still stand in `history` (parents first): those no revert undid,
 * and those that landed after every revert that undid one.
 */
export const makeStandingCopies = (history: ReadonlyArray<ListedCommit>) => {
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
  const reverts = history.flatMap(({ sha, message }, at) =>
    [...message.matchAll(REVERTED)].flatMap(([, name = "", kept]) => {
      const undone = named(name);
      if (undone === undefined) return [];
      const stays = upTo(kept === undefined ? undone.parents[0] : named(kept)?.sha);
      return [{ sha, at, removed: upTo(undone.sha).difference(stays) }];
    }),
  );
  const isInForce = (revert: (typeof reverts)[number]): boolean =>
    !reverts.some(
      (later) => later.at > revert.at && later.removed.has(revert.sha) && isInForce(later),
    );
  const inForce = reverts.filter(isInForce);

  return (copies: ReadonlyArray<ListedCommit>) => {
    const against = inForce.filter(({ removed }) => copies.some(({ sha }) => removed.has(sha)));
    if (against.length === 0) return copies;
    return copies.filter((copy) => {
      const before = upTo(copy.sha);
      return against.every(({ sha }) => before.has(sha));
    });
  };
};
