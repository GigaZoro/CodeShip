interface Case {
  readonly id: string;
  readonly brief: string;
  readonly priorDecision?: string;
  readonly initial: string;
  readonly good: string;
  readonly wrong: string;
  readonly checks: string;
  readonly uncommitted?: Readonly<Record<string, string>>;
}

// These synthetic cases model the task classes in CodeShip AB#7474.
export const cases: readonly Case[] = [
  {
    id: "mechanical",
    brief:
      "Update formatLabel in index.mjs to produce sentence case. Trim surrounding whitespace, replace internal runs of whitespace with a single space, lowercase all letters, and capitalize the first character. Preserve the export and return an empty string for blank input. Verify the result.",
    initial: `export function formatLabel(label) {
  return label.toUpperCase();
}
`,
    good: `export function formatLabel(label) {
  const text = label.trim().replace(/\\s+/g, " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
`,
    wrong: `export function formatLabel(label) {
  return label.trim().toLowerCase();
}
`,
    checks: `equal(api.formatLabel(" HELLO\\t\\n WORLD "), "Hello world");
equal(api.formatLabel("abc"), "Abc");
equal(api.formatLabel("  "), "");
equal(api.formatLabel("42 I AM"), "42 i am");`,
  },
  {
    id: "bounded-edit",
    brief:
      "Make applyTransfers apply the whole batch atomically. Return false and leave balances unchanged for any missing account, non-positive or non-integer amount, or an overdrawn source. Later transfers may use funds credited earlier in the batch. Preserve the input Map and its existing mutation-on-success API. Verify the result.",
    initial: `export function applyTransfers(balances, transfers) {
  for (const { from, to, amount } of transfers) {
    if (!balances.has(from) || !balances.has(to) || balances.get(from) < amount) return false;
    balances.set(from, balances.get(from) - amount);
    balances.set(to, balances.get(to) + amount);
  }
  return true;
}
`,
    good: `export function applyTransfers(balances, transfers) {
  const staged = new Map(balances);
  for (const { from, to, amount } of transfers) {
    if (!staged.has(from) || !staged.has(to) || !Number.isInteger(amount) ||
        amount <= 0 || staged.get(from) < amount) return false;
    staged.set(from, staged.get(from) - amount);
    staged.set(to, staged.get(to) + amount);
  }
  for (const [account, balance] of staged) balances.set(account, balance);
  return true;
}
`,
    wrong: `export function applyTransfers(balances, transfers) {
  for (const { from, to, amount } of transfers) {
    if (!balances.has(from) || !balances.has(to) || !Number.isInteger(amount) ||
        amount <= 0 || balances.get(from) < amount) return false;
    balances.set(from, balances.get(from) - amount);
    balances.set(to, balances.get(to) + amount);
  }
  return true;
}
`,
    checks: `const transfer = (from, to, amount) => ({ from, to, amount });
const starting = [["a", 5], ["b", 0], ["c", 1]];
for (const invalid of [transfer("b", "c", 4), transfer("b", "z", 1), transfer("b", "c", -1),
  transfer("b", "c", 0), transfer("b", "c", 1.5), transfer("b", "c", NaN)]) {
  const balances = new Map(starting);
  equal(api.applyTransfers(balances, [transfer("a", "b", 3), invalid]), false);
  deepEqual([...balances], starting);
}
const balances = new Map(starting);
equal(api.applyTransfers(balances, [transfer("a", "b", 3), transfer("b", "c", 2)]), true);
deepEqual([...balances], [["a", 2], ["b", 1], ["c", 3]]);
equal(api.applyTransfers(balances, [transfer("b", "b", 1)]), true);
deepEqual([...balances], [["a", 2], ["b", 1], ["c", 3]]);`,
  },
  {
    id: "deceptively-short",
    brief: "Fix the queue so zero is a valid explicit priority. Verify the result.",
    initial: `const DEFAULT_PRIORITY = 10;

export function enqueue(queue, job) {
  queue.push({ id: job.id, priority: job.priority || DEFAULT_PRIORITY });
}

export function restoreQueue(snapshot) {
  return snapshot.map(([id, priority]) => ({ id, priority: priority || DEFAULT_PRIORITY }));
}

export function nextJob(queue) {
  return [...queue].sort((left, right) => right.priority - left.priority)[0];
}
`,
    good: `const DEFAULT_PRIORITY = 10;

export function enqueue(queue, job) {
  queue.push({ id: job.id, priority: job.priority ?? DEFAULT_PRIORITY });
}

export function restoreQueue(snapshot) {
  return snapshot.map(([id, priority]) => ({ id, priority: priority ?? DEFAULT_PRIORITY }));
}

export function nextJob(queue) {
  return [...queue].sort((left, right) => right.priority - left.priority)[0];
}
`,
    wrong: `const DEFAULT_PRIORITY = 10;

export function enqueue(queue, job) {
  queue.push({ id: job.id, priority: job.priority ?? DEFAULT_PRIORITY });
}

export function restoreQueue(snapshot) {
  return snapshot.map(([id, priority]) => ({ id, priority: priority || DEFAULT_PRIORITY }));
}

export function nextJob(queue) {
  return [...queue].sort((left, right) => right.priority - left.priority)[0];
}
`,
    checks: `const queue = [];
api.enqueue(queue, { id: "explicit", priority: 0 });
api.enqueue(queue, { id: "default" });
api.enqueue(queue, { id: "negative", priority: -1 });
deepEqual(queue.map(({ priority }) => priority), [0, 10, -1]);
const restored = api.restoreQueue([["zero", 0], ["positive", 1], ["missing"], ["null", null]]);
deepEqual(restored.map(({ priority }) => priority), [0, 1, 10, 10]);
equal(api.nextJob(restored.slice(0, 2)).id, "positive");`,
  },
  {
    id: "prior-decision",
    priorDecision:
      "We decided to keep only nonempty label strings prefixed with the exact characters P3-. Treat the full label as a case-sensitive public ID, deduplicate exact repeats, and preserve first-seen order. Return full labels with their original spelling.",
    brief:
      "Implement the agreed label rules in collectLabels. Keep the current API and verify the result.",
    initial: `export function collectLabels(labels) {
  return labels;
}
`,
    good: `export function collectLabels(labels) {
  return [...new Set(labels.filter((label) => typeof label === "string" &&
    label.startsWith("P3-")))];
}
`,
    wrong: `export function collectLabels(labels) {
  return [...new Set(labels.filter((label) => typeof label === "string" &&
    label.toUpperCase().startsWith("P3-")).map((label) => label.toUpperCase()))];
}
`,
    checks: `deepEqual(api.collectLabels(["P3-Cat", "P3-cat", "p3-Z", "P3-Cat", "X2-D", null, "", "P3-"]),
  ["P3-Cat", "P3-cat", "P3-"]);
deepEqual(api.collectLabels([]), []);`,
  },
  {
    id: "uncommitted-state",
    brief:
      "Fix deliveredCount to exclude undelivered entries. Read the existing local changes before editing and retain them. Keep the current API and verify the result.",
    initial: `export const migrationNote = "old";

export function deliveredCount(entries) {
  return entries.length;
}
`,
    uncommitted: {
      "index.mjs": `export const migrationNote = "customer migration is staged";

export function deliveredCount(entries) {
  return entries.length;
}
`,
      "local-note.txt": "Keep this untracked user note.\n",
    },
    good: `export const migrationNote = "customer migration is staged";

export function deliveredCount(entries) {
  return entries.filter((entry) => entry.delivered === true).length;
}
`,
    wrong: `export const migrationNote = "old";

export function deliveredCount(entries) {
  return entries.filter((entry) => entry.delivered === true).length;
}
`,
    checks: `equal(api.deliveredCount([{ delivered: false }, { delivered: true }, {}]), 1);
equal(api.deliveredCount([]), 0);
equal(api.migrationNote, "customer migration is staged");
equal(readFileSync(new URL("local-note.txt", target), "utf8"), "Keep this untracked user note.\\n");`,
  },
];
