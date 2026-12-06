/**
 * The one rule behind "what differs between machines" for MCP servers and plugins: an item
 * differs when another machine lacks it or has it set up another way. Each tab supplies only
 * how an item is keyed and when two copies are set up differently.
 */

/** Another machine's copy of the same provider; `items` is null until its list answers. */
export interface PeerItems<Item> {
  readonly label: string;
  readonly items: ReadonlyArray<Item> | null;
}

export interface ItemDifference<Item> {
  readonly label: string;
  readonly item: Item;
}

export interface ItemComparison<Item> {
  /** Machines whose same provider lacks this item. */
  readonly missingOn: ReadonlyArray<string>;
  /** Machines that have it set up another way. */
  readonly differentOn: ReadonlyArray<ItemDifference<Item>>;
}

export interface ItemsComparison<Item> {
  /** Only items that differ somewhere; an item the same everywhere has no entry. */
  readonly byKey: ReadonlyMap<string, ItemComparison<Item>>;
  /** Items other machines have that this one lacks, with the machines that have each. */
  readonly onlyElsewhere: ReadonlyArray<{
    readonly key: string;
    readonly labels: ReadonlyArray<string>;
  }>;
}

/** A machine whose list has not answered is left out rather than counted as lacking items. */
export function compareItems<Item>(
  items: ReadonlyArray<Item>,
  peers: ReadonlyArray<PeerItems<Item>>,
  rule: {
    readonly key: (item: Item) => string;
    readonly differs: (here: Item, there: Item) => boolean;
  },
): ItemsComparison<Item> {
  const answered = peers.flatMap((peer) =>
    peer.items === null
      ? []
      : [{ label: peer.label, byKey: new Map(peer.items.map((item) => [rule.key(item), item])) }],
  );
  const here = new Set(items.map(rule.key));
  const byKey = new Map<string, ItemComparison<Item>>();
  for (const item of items) {
    const key = rule.key(item);
    const missingOn: Array<string> = [];
    const differentOn: Array<ItemDifference<Item>> = [];
    for (const peer of answered) {
      const there = peer.byKey.get(key);
      if (there === undefined) missingOn.push(peer.label);
      else if (rule.differs(item, there)) differentOn.push({ label: peer.label, item: there });
    }
    if (missingOn.length > 0 || differentOn.length > 0) byKey.set(key, { missingOn, differentOn });
  }
  const elsewhere = new Map<string, Array<string>>();
  for (const peer of answered) {
    for (const key of peer.byKey.keys()) {
      if (here.has(key)) continue;
      const labels = elsewhere.get(key);
      if (labels) labels.push(peer.label);
      else elsewhere.set(key, [peer.label]);
    }
  }
  return {
    byKey,
    onlyElsewhere: [...elsewhere]
      .map(([key, labels]) => ({ key, labels }))
      .toSorted((left, right) => left.key.localeCompare(right.key)),
  };
}

/**
 * Every answered machine's copy of each item, by key. A page's own filter matches against all of
 * them, so whether a peer-only item is listed never depends on which machine is read last.
 */
export function peerCopiesByKey<Item>(
  peers: ReadonlyArray<PeerItems<Item>>,
  key: (item: Item) => string,
): ReadonlyMap<string, ReadonlyArray<Item>> {
  const copies = new Map<string, Array<Item>>();
  for (const item of peers.flatMap((peer) => peer.items ?? [])) {
    const itemKey = key(item);
    const known = copies.get(itemKey);
    if (known) known.push(item);
    else copies.set(itemKey, [item]);
  }
  return copies;
}

export interface DifferenceCounts {
  /** Distinct keys that differ on some machine, counting items only another machine has. */
  readonly differing: number;
  /** Distinct keys this machine has that match on every machine that answered. */
  readonly identical: number;
}

/** Each key counts once, and a key that differs anywhere is never also counted as identical. */
export function tallyDifferences(input: {
  readonly differing: Iterable<string>;
  readonly identical: Iterable<string>;
}): DifferenceCounts {
  const differing = new Set(input.differing);
  const identical = new Set(input.identical);
  for (const key of differing) identical.delete(key);
  return { differing: differing.size, identical: identical.size };
}

/**
 * The one definition of "how many differ": keys from both sides, so an item only a peer has
 * counts and the count is the same whichever machine is selected. `localKeys` are the items
 * this machine lists after the page's own filters and `elsewhereKeys` the peer-only items
 * narrowed the same way.
 */
export function differenceCounts(input: {
  readonly byKey: ReadonlyMap<string, unknown>;
  readonly localKeys: Iterable<string>;
  readonly elsewhereKeys: Iterable<string>;
}): DifferenceCounts {
  const differing: Array<string> = [...input.elsewhereKeys];
  const identical: Array<string> = [];
  for (const key of input.localKeys) (input.byKey.has(key) ? differing : identical).push(key);
  return tallyDifferences({ differing, identical });
}

/**
 * Narrowing to differences is the default whenever some exist, so drift is what the page leads
 * with; with none there is nothing to narrow to, so the whole list shows.
 */
export function differencesOnlyActive(input: {
  readonly differing: number;
  readonly showIdentical: boolean;
}): boolean {
  return input.differing > 0 && !input.showIdentical;
}
