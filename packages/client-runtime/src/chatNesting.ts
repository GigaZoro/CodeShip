import { Atom } from "effect/reactivity";

export interface ChatNestingAccessors<T> {
  readonly keyOf: (thread: T) => string;
  /** The key of the chat this one came from (`chatParentRef`), or null. */
  readonly parentKeyOf: (thread: T) => string | null;
}

export interface NestedChatRow<T> {
  readonly thread: T;
  readonly key: string;
  /** 0 for a top-level row, at most 2; deeper chats list at 2 after their depth-2 ancestor. */
  readonly depth: number;
  /** The row this one lists under, or null at the top level. */
  readonly parentKey: string | null;
  /** Rows listed directly under this one; 0 for a row without children. */
  readonly childCount: number;
  /** Meaningful only with children. */
  readonly expanded: boolean;
}

const NO_PARENT = -1;

/**
 * Rows the user opened (true) or closed; any other row starts closed. A close records the chat
 * that was open then (or false), so revealing that same chat no longer reopens the row.
 */
export type ChatParentOpenState = ReadonlyMap<string, boolean | string>;

/**
 * Lists each chat under its parent when both are in `threads` (one section or folder, in display
 * order), at most 2 deep. Closed rows hide their children, but `revealKey` (the open chat) opens
 * its ancestors unless the user closed one while that chat was open. O(n): each ancestry resolves once, a cycle breaks where it closes.
 */
export function nestChatRows<T>(
  threads: ReadonlyArray<T>,
  accessors: ChatNestingAccessors<T>,
  options: { readonly openState: ChatParentOpenState; readonly revealKey?: string | null },
): NestedChatRow<T>[] {
  const count = threads.length;
  const keys = threads.map(accessors.keyOf);
  const indexByKey = new Map<string, number>();
  keys.forEach((key, index) => {
    if (!indexByKey.has(key)) indexByKey.set(key, index);
  });
  const parentIndex = new Int32Array(count).fill(NO_PARENT);
  for (let index = 0; index < count; index += 1) {
    const parentKey = accessors.parentKeyOf(threads[index]!);
    const parent = parentKey === null ? undefined : indexByKey.get(parentKey);
    if (parent !== undefined && parent !== index) parentIndex[index] = parent;
  }

  const depth = new Int32Array(count).fill(-1);
  const rootOf = new Int32Array(count);
  // The ancestor at depth 1 and depth 2 on each thread's path, itself included.
  const atDepth1 = new Int32Array(count).fill(NO_PARENT);
  const atDepth2 = new Int32Array(count).fill(NO_PARENT);
  const onPath = new Uint8Array(count);
  const path: number[] = [];
  for (let start = 0; start < count; start += 1) {
    if (depth[start] !== -1) continue;
    let cursor = start;
    while (depth[cursor] === -1 && onPath[cursor] === 0) {
      onPath[cursor] = 1;
      path.push(cursor);
      const parent = parentIndex[cursor]!;
      if (parent === NO_PARENT) break;
      cursor = parent;
    }
    // A cycle closes on a thread already on the path; the last thread walked becomes a root.
    if (depth[cursor] === -1) parentIndex[path[path.length - 1]!] = NO_PARENT;
    for (let step = path.length - 1; step >= 0; step -= 1) {
      const index = path[step]!;
      onPath[index] = 0;
      const parent = parentIndex[index]!;
      if (parent === NO_PARENT) {
        depth[index] = 0;
        rootOf[index] = index;
        continue;
      }
      const own = depth[parent]! + 1;
      depth[index] = own;
      rootOf[index] = rootOf[parent]!;
      atDepth1[index] = own === 1 ? index : atDepth1[parent]!;
      atDepth2[index] = own === 2 ? index : atDepth2[parent]!;
    }
    path.length = 0;
  }

  // Display parent: the root at depth 1, the depth-1 ancestor below that. Deeper threads
  // follow their depth-2 ancestor instead of becoming its children.
  const children: number[][] = Array.from({ length: count }, () => []);
  const followers: number[][] = Array.from({ length: count }, () => []);
  for (let index = 0; index < count; index += 1) {
    const own = depth[index]!;
    if (own === 1) children[rootOf[index]!]!.push(index);
    else if (own === 2) children[atDepth1[index]!]!.push(index);
    else if (own > 2) followers[atDepth2[index]!]!.push(index);
  }

  const expanded = new Set<number>();
  for (const [key, open] of options.openState) {
    const index = indexByKey.get(key);
    if (open === true && index !== undefined) expanded.add(index);
  }
  const reveal =
    options.revealKey === undefined || options.revealKey === null
      ? undefined
      : indexByKey.get(options.revealKey);
  const revealAncestor = (index: number) => {
    if (options.openState.get(keys[index]!) !== options.revealKey) expanded.add(index);
  };
  if (reveal !== undefined && depth[reveal]! > 0) {
    revealAncestor(rootOf[reveal]!);
    if (depth[reveal]! > 1) revealAncestor(atDepth1[reveal]!);
  }

  const rows: NestedChatRow<T>[] = [];
  const push = (index: number, rowDepth: number, parent: number) =>
    rows.push({
      thread: threads[index]!,
      key: keys[index]!,
      depth: rowDepth,
      parentKey: parent === NO_PARENT ? null : keys[parent]!,
      childCount: children[index]!.length,
      expanded: expanded.has(index),
    });
  for (let root = 0; root < count; root += 1) {
    if (depth[root] !== 0) continue;
    push(root, 0, NO_PARENT);
    if (!expanded.has(root)) continue;
    for (const child of children[root]!) {
      push(child, 1, root);
      if (!expanded.has(child)) continue;
      for (const grandchild of children[child]!) {
        push(grandchild, 2, child);
        for (const follower of followers[grandchild]!) push(follower, 2, child);
      }
    }
  }
  return rows;
}

export interface ChatFamily {
  /** The furthest ancestor of the focus chat among the threads. */
  readonly rootKey: string;
  /** The root and every chat under it. */
  readonly keys: ReadonlySet<string>;
}

/** The family `focusKey` belongs to, or null when `focusKey` is not among `threads`. */
export function chatFamily<T>(
  threads: ReadonlyArray<T>,
  accessors: ChatNestingAccessors<T>,
  focusKey: string,
): ChatFamily | null {
  const parentByKey = new Map<string, string | null>();
  const childrenByKey = new Map<string, string[]>();
  for (const thread of threads) {
    const key = accessors.keyOf(thread);
    const parent = accessors.parentKeyOf(thread);
    parentByKey.set(key, parent === key ? null : parent);
  }
  if (!parentByKey.has(focusKey)) return null;
  for (const [key, parent] of parentByKey) {
    if (parent === null || !parentByKey.has(parent)) continue;
    const siblings = childrenByKey.get(parent);
    if (siblings) siblings.push(key);
    else childrenByKey.set(parent, [key]);
  }
  let root = focusKey;
  const seen = new Set([root]);
  for (;;) {
    const parent = parentByKey.get(root);
    if (parent === null || parent === undefined || !parentByKey.has(parent) || seen.has(parent))
      break;
    seen.add(parent);
    root = parent;
  }
  const family = new Set([root]);
  const queue = [root];
  while (queue.length > 0) {
    for (const child of childrenByKey.get(queue.pop()!) ?? []) {
      if (family.has(child)) continue;
      family.add(child);
      queue.push(child);
    }
  }
  return { rootKey: root, keys: family };
}

/** Parents the user opened or closed this session, by the client's own thread key. */
export const chatParentOpenStateAtom = Atom.make<ChatParentOpenState>(
  new Map<string, boolean>(),
).pipe(Atom.keepAlive);

/** `openChatKey` is the chat open when the user acts, so a close sticks while it stays open. */
export function setChatParentOpen(
  state: ChatParentOpenState,
  key: string,
  open: boolean,
  openChatKey: string | null = null,
): ChatParentOpenState {
  return new Map(state).set(key, open || (openChatKey ?? false));
}
