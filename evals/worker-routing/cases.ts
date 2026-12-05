export type CaseCategory = "ordinary" | "multi-file" | "risk-floor";

/** Files besides index.mjs. A file a variant omits keeps its initial contents. */
interface ExtraFiles {
  readonly initial: Readonly<Record<string, string>>;
  readonly good: Readonly<Record<string, string>>;
  readonly wrong: Readonly<Record<string, string>>;
}

export interface Case {
  readonly id: string;
  readonly category: CaseCategory;
  readonly brief: string;
  readonly priorDecision?: string;
  readonly initial: string;
  readonly good: string;
  readonly wrong: string;
  readonly checks: string;
  readonly uncommitted?: Readonly<Record<string, string>>;
  readonly extraFiles?: ExtraFiles;
}

export function fixtureFiles(
  entry: Case,
  variant: "initial" | "good" | "wrong",
): Readonly<Record<string, string>> {
  return {
    ...entry.extraFiles?.initial,
    ...entry.extraFiles?.[variant],
    "index.mjs": entry[variant],
  };
}

// These synthetic cases model the task classes in CodeShip AB#7474 and the routing mix in AB#7961.
export const cases: readonly Case[] = [
  {
    id: "mechanical",
    category: "ordinary",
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
    category: "risk-floor",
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
    category: "ordinary",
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
    category: "ordinary",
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
    category: "ordinary",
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
  {
    id: "slugify",
    category: "ordinary",
    brief:
      "Make slugify in index.mjs lowercase the text, turn every run of characters other than a-z and 0-9 into one hyphen, and strip leading and trailing hyphens. Return an empty string when nothing remains. Verify the result.",
    initial: `export function slugify(text) {
  return text.toLowerCase();
}
`,
    good: `export function slugify(text) {
  let slug = "";
  for (const char of text.toLowerCase()) {
    const alphanumeric = (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
    if (alphanumeric) slug += char;
    else if (slug !== "" && !slug.endsWith("-")) slug += "-";
  }
  return slug.endsWith("-") ? slug.slice(0, -1) : slug;
}
`,
    wrong: `export function slugify(text) {
  let slug = "";
  for (const char of text.toLowerCase()) {
    const alphanumeric = (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
    if (alphanumeric) slug += char;
    else if (!slug.endsWith("-")) slug += "-";
  }
  return slug;
}
`,
    checks: `equal(api.slugify("Hello, World!"), "hello-world");
equal(api.slugify("  Already--Slug  "), "already-slug");
equal(api.slugify("v2 Release 10"), "v2-release-10");
equal(api.slugify("***"), "");`,
  },
  {
    id: "chunk",
    category: "ordinary",
    brief:
      "Implement chunk(items, size) in index.mjs. It returns consecutive arrays of at most size items without changing the input, and throws a RangeError unless size is a positive integer. Verify the result.",
    initial: `export function chunk(items, size) {
  return items;
}
`,
    good: `export function chunk(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError("size must be a positive integer");
  const chunks = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}
`,
    wrong: `export function chunk(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}
`,
    checks: `deepEqual(api.chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
deepEqual(api.chunk([], 3), []);
const input = [1, 2, 3];
api.chunk(input, 2);
deepEqual(input, [1, 2, 3]);
for (const size of [0, -1, 1.5, NaN]) {
  let thrown;
  try { api.chunk([1], size); } catch (error) { thrown = error; }
  equal(thrown instanceof RangeError, true);
}`,
  },
  {
    id: "parse-duration",
    category: "ordinary",
    brief:
      "Make parseDuration in index.mjs convert strings such as 1h30m, 45s or 2h5m10s into whole seconds. Units are h, m and s, each at most once and in that order. Throw a TypeError for anything else, including an empty string. Verify the result.",
    initial: `export function parseDuration(text) {
  return Number(text);
}
`,
    good: `const UNITS = [["h", 3600], ["m", 60], ["s", 1]];

export function parseDuration(text) {
  let rest = text;
  let seconds = 0;
  let matched = false;
  for (const [unit, factor] of UNITS) {
    let digits = 0;
    while (digits < rest.length && rest[digits] >= "0" && rest[digits] <= "9") digits++;
    if (digits > 0 && rest[digits] === unit) {
      seconds += Number(rest.slice(0, digits)) * factor;
      rest = rest.slice(digits + 1);
      matched = true;
    }
  }
  if (!matched || rest !== "") throw new TypeError("invalid duration");
  return seconds;
}
`,
    wrong: `const UNITS = [["h", 3600], ["m", 60], ["s", 1]];

export function parseDuration(text) {
  let rest = text;
  let seconds = 0;
  for (const [unit, factor] of UNITS) {
    let digits = 0;
    while (digits < rest.length && rest[digits] >= "0" && rest[digits] <= "9") digits++;
    if (digits > 0 && rest[digits] === unit) {
      seconds += Number(rest.slice(0, digits)) * factor;
      rest = rest.slice(digits + 1);
    }
  }
  return seconds;
}
`,
    checks: `equal(api.parseDuration("1h30m"), 5400);
equal(api.parseDuration("45s"), 45);
equal(api.parseDuration("2h5m10s"), 7510);
for (const bad of ["", "10", "5m1h", "1x", "1h junk", "m"]) {
  let thrown;
  try { api.parseDuration(bad); } catch (error) { thrown = error; }
  equal(thrown instanceof TypeError, true);
}`,
  },
  {
    id: "group-by",
    category: "ordinary",
    brief:
      "Implement groupBy(items, keyOf) in index.mjs. It returns a Map from each key to the items with that key, in input order, with keys in order of first appearance. Verify the result.",
    initial: `export function groupBy(items, keyOf) {
  return new Map();
}
`,
    good: `export function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}
`,
    wrong: `export function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1))) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}
`,
    checks: `const groups = api.groupBy([{ n: "b1", k: "b" }, { n: "a1", k: "a" }, { n: "b2", k: "b" }], (item) => item.k);
deepEqual([...groups.keys()], ["b", "a"]);
deepEqual(groups.get("b").map((item) => item.n), ["b1", "b2"]);
equal(api.groupBy([], (item) => item).size, 0);`,
  },
  {
    id: "dedupe-by",
    category: "ordinary",
    brief:
      "Implement dedupeBy(items, keyOf) in index.mjs. Keep the first item for each key, preserve input order, and leave the input unchanged. Verify the result.",
    initial: `export function dedupeBy(items, keyOf) {
  return items;
}
`,
    good: `export function dedupeBy(items, keyOf) {
  const seen = new Set();
  return items.filter((item) => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
`,
    wrong: `export function dedupeBy(items, keyOf) {
  return [...new Map(items.map((item) => [keyOf(item), item])).values()];
}
`,
    checks: `const input = [{ id: 1, v: "first" }, { id: 2, v: "x" }, { id: 1, v: "last" }];
deepEqual(api.dedupeBy(input, (item) => item.id), [{ id: 1, v: "first" }, { id: 2, v: "x" }]);
equal(input.length, 3);
deepEqual(api.dedupeBy([], (item) => item), []);`,
  },
  {
    id: "truncate",
    category: "ordinary",
    brief:
      "Make truncate(text, max) in index.mjs return text unchanged when it fits in max characters. Otherwise return a string of exactly max characters ending in a single ellipsis character (U+2026). Throw a RangeError when max is less than 1. Verify the result.",
    initial: `export function truncate(text, max) {
  return text.slice(0, max);
}
`,
    good: `export function truncate(text, max) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("max must be at least 1");
  return text.length <= max ? text : text.slice(0, max - 1) + "\\u2026";
}
`,
    wrong: `export function truncate(text, max) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("max must be at least 1");
  return text.length <= max ? text : text.slice(0, max) + "\\u2026";
}
`,
    checks: `equal(api.truncate("hello", 5), "hello");
equal(api.truncate("hello world", 8), "hello w\\u2026");
equal(api.truncate("abc", 1), "\\u2026");
let thrown;
try { api.truncate("abc", 0); } catch (error) { thrown = error; }
equal(thrown instanceof RangeError, true);`,
  },
  {
    id: "backoff-delay",
    category: "ordinary",
    brief:
      "Implement backoffDelay(attempt, baseMs, capMs) in index.mjs. Attempt 0 waits baseMs, each later attempt doubles the wait, and the wait never exceeds capMs. It must stay finite for very large attempt numbers. Verify the result.",
    initial: `export function backoffDelay(attempt, baseMs, capMs) {
  return baseMs;
}
`,
    good: `export function backoffDelay(attempt, baseMs, capMs) {
  if (attempt >= 52) return capMs;
  return Math.min(baseMs * 2 ** attempt, capMs);
}
`,
    wrong: `export function backoffDelay(attempt, baseMs, capMs) {
  return baseMs * 2 ** attempt;
}
`,
    checks: `equal(api.backoffDelay(0, 100, 5000), 100);
equal(api.backoffDelay(3, 100, 5000), 800);
equal(api.backoffDelay(6, 100, 5000), 5000);
equal(api.backoffDelay(5000, 100, 5000), 5000);`,
  },
  {
    id: "deep-merge",
    category: "ordinary",
    brief:
      "Implement deepMerge(base, override) in index.mjs. Plain objects merge recursively, any other override value (including arrays and null) replaces the base value, and neither input is mutated. Verify the result.",
    initial: `export function deepMerge(base, override) {
  return override;
}
`,
    good: `const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function deepMerge(base, override) {
  if (!isPlain(base) || !isPlain(override)) return override;
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    merged[key] = key in base ? deepMerge(base[key], value) : value;
  }
  return merged;
}
`,
    wrong: `const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function deepMerge(base, override) {
  if (!isPlain(base) || !isPlain(override)) return override;
  for (const [key, value] of Object.entries(override)) {
    base[key] = key in base ? deepMerge(base[key], value) : value;
  }
  return base;
}
`,
    checks: `const base = { a: 1, nested: { x: 1, y: [1, 2] }, keep: true };
const override = { nested: { y: [3], z: null }, a: undefined };
const merged = api.deepMerge(base, override);
deepEqual(merged, { a: undefined, nested: { x: 1, y: [3], z: null }, keep: true });
deepEqual(base, { a: 1, nested: { x: 1, y: [1, 2] }, keep: true });
deepEqual(override, { nested: { y: [3], z: null }, a: undefined });
equal(api.deepMerge({ a: { b: 1 } }, { a: null }).a, null);`,
  },
  {
    id: "format-bytes",
    category: "ordinary",
    brief:
      "Implement formatBytes(bytes) in index.mjs using 1024-based units B, KB, MB and GB. Show whole bytes for B and one decimal for the others, dropping a trailing .0, for example 512 B, 1.5 KB, 2 MB. Cap at GB. Throw a RangeError for negative or non-finite input. Verify the result.",
    initial: `export function formatBytes(bytes) {
  return String(bytes);
}
`,
    good: `const UNITS = ["B", "KB", "MB", "GB"];

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError("bytes must be a finite non-negative number");
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return Math.round(value) + " B";
  return String(Number(value.toFixed(1))) + " " + UNITS[unit];
}
`,
    wrong: `const UNITS = ["B", "KB", "MB", "GB"];

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError("bytes must be a finite non-negative number");
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  if (unit === 0) return Math.round(value) + " B";
  return String(Number(value.toFixed(1))) + " " + UNITS[unit];
}
`,
    checks: `equal(api.formatBytes(512), "512 B");
equal(api.formatBytes(1536), "1.5 KB");
equal(api.formatBytes(2 * 1024 * 1024), "2 MB");
equal(api.formatBytes(5 * 1024 ** 4), "5120 GB");
for (const bad of [-1, Infinity, NaN]) {
  let thrown;
  try { api.formatBytes(bad); } catch (error) { thrown = error; }
  equal(thrown instanceof RangeError, true);
}`,
  },
  {
    id: "percentile",
    category: "ordinary",
    brief:
      "Implement percentile(values, p) in index.mjs using the nearest-rank method on a sorted copy: the value at rank ceil(p / 100 * n), with p = 0 returning the minimum. Do not mutate the input. Throw a RangeError for an empty list or p outside 0 to 100. Verify the result.",
    initial: `export function percentile(values, p) {
  return values[0];
}
`,
    good: `export function percentile(values, p) {
  if (values.length === 0 || !(p >= 0 && p <= 100)) throw new RangeError("invalid percentile request");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}
`,
    wrong: `export function percentile(values, p) {
  if (values.length === 0 || !(p >= 0 && p <= 100)) throw new RangeError("invalid percentile request");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((p / 100) * sorted.length)];
}
`,
    checks: `const values = [15, 20, 35, 40, 50];
equal(api.percentile(values, 30), 20);
equal(api.percentile(values, 40), 20);
equal(api.percentile(values, 50), 35);
equal(api.percentile(values, 100), 50);
equal(api.percentile(values, 0), 15);
deepEqual(values, [15, 20, 35, 40, 50]);
equal(api.percentile([3, 1, 2], 100), 3);
for (const [list, p] of [[[], 50], [[1], -1], [[1], 101]]) {
  let thrown;
  try { api.percentile(list, p); } catch (error) { thrown = error; }
  equal(thrown instanceof RangeError, true);
}`,
  },
  {
    id: "parse-query",
    category: "ordinary",
    brief:
      "Implement parseQuery(search) in index.mjs for strings like ?a=1&b=2&a=3. Ignore a leading ?, decode percent escapes and treat + as a space, give a key without = an empty string value, and return an object where a repeated key becomes an array of its values in order. Verify the result.",
    initial: `export function parseQuery(search) {
  return {};
}
`,
    good: `export function parseQuery(search) {
  const result = {};
  const text = search.startsWith("?") ? search.slice(1) : search;
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const at = pair.indexOf("=");
    const decode = (part) => decodeURIComponent(part.split("+").join(" "));
    const key = decode(at === -1 ? pair : pair.slice(0, at));
    const value = at === -1 ? "" : decode(pair.slice(at + 1));
    if (!(key in result)) result[key] = value;
    else if (Array.isArray(result[key])) result[key].push(value);
    else result[key] = [result[key], value];
  }
  return result;
}
`,
    wrong: `export function parseQuery(search) {
  const result = {};
  const text = search.startsWith("?") ? search.slice(1) : search;
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const at = pair.indexOf("=");
    const decode = (part) => decodeURIComponent(part.split("+").join(" "));
    result[decode(at === -1 ? pair : pair.slice(0, at))] = at === -1 ? "" : decode(pair.slice(at + 1));
  }
  return result;
}
`,
    checks: `deepEqual(api.parseQuery("?a=1&b=two+words&a=3&a=4"), { a: ["1", "3", "4"], b: "two words" });
deepEqual(api.parseQuery("flag&x=%2F"), { flag: "", x: "/" });
deepEqual(api.parseQuery(""), {});`,
  },
  {
    id: "multi-file-config-timeout",
    category: "multi-file",
    brief:
      "loadConfig in index.mjs builds its settings from defaults.mjs and checks them with validate.mjs. Add a timeoutMs setting that defaults to 30000 and must be a positive integer, so loadConfig throws a RangeError for anything else. Existing settings keep working. Verify the result.",
    initial: `import { DEFAULTS } from "./defaults.mjs";
import { validate } from "./validate.mjs";

export function loadConfig(raw) {
  const config = { ...DEFAULTS, ...raw };
  validate(config);
  return config;
}
`,
    good: `import { DEFAULTS } from "./defaults.mjs";
import { validate } from "./validate.mjs";

export function loadConfig(raw) {
  const config = { ...DEFAULTS, ...raw };
  validate(config);
  return config;
}
`,
    wrong: `import { DEFAULTS } from "./defaults.mjs";
import { validate } from "./validate.mjs";

export function loadConfig(raw) {
  const config = { ...DEFAULTS, ...raw };
  validate(config);
  return config;
}
`,
    checks: `equal(api.loadConfig({}).timeoutMs, 30000);
equal(api.loadConfig({ timeoutMs: 5 }).timeoutMs, 5);
equal(api.loadConfig({ retries: 1 }).retries, 1);
for (const bad of [0, -1, 1.5, "10", NaN]) {
  let thrown;
  try { api.loadConfig({ timeoutMs: bad }); } catch (error) { thrown = error; }
  equal(thrown instanceof RangeError, true);
}
let retriesError;
try { api.loadConfig({ retries: -1 }); } catch (error) { retriesError = error; }
equal(retriesError instanceof RangeError, true);`,
    extraFiles: {
      initial: {
        "defaults.mjs": `export const DEFAULTS = { retries: 3 };
`,
        "validate.mjs": `export function validate(config) {
  if (!Number.isInteger(config.retries) || config.retries < 0) {
    throw new RangeError("retries must be a non-negative integer");
  }
}
`,
      },
      good: {
        "defaults.mjs": `export const DEFAULTS = { retries: 3, timeoutMs: 30000 };
`,
        "validate.mjs": `export function validate(config) {
  if (!Number.isInteger(config.retries) || config.retries < 0) {
    throw new RangeError("retries must be a non-negative integer");
  }
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1) {
    throw new RangeError("timeoutMs must be a positive integer");
  }
}
`,
      },
      wrong: {
        "defaults.mjs": `export const DEFAULTS = { retries: 3, timeoutMs: 30000 };
`,
      },
    },
  },
  {
    id: "multi-file-emitter-unsubscribe",
    category: "multi-file",
    brief:
      "A handler that unsubscribes itself while an event is being emitted makes the bus skip the next handler. Fix it so every handler subscribed when emit starts runs exactly once, and a handler removed during emit by another handler does not run later in the same emit. bus.on must keep returning an unsubscribe function. Verify the result.",
    initial: `import { Emitter } from "./emitter.mjs";

export function createBus() {
  const emitter = new Emitter();
  return {
    on: (name, handler) => emitter.on(name, handler),
    emit: (name, payload) => emitter.emit(name, payload),
  };
}
`,
    good: `import { Emitter } from "./emitter.mjs";

export function createBus() {
  const emitter = new Emitter();
  return {
    on: (name, handler) => emitter.on(name, handler),
    emit: (name, payload) => emitter.emit(name, payload),
  };
}
`,
    wrong: `import { Emitter } from "./emitter.mjs";

export function createBus() {
  const emitter = new Emitter();
  return {
    on: (name, handler) => emitter.on(name, handler),
    emit: (name, payload) => emitter.emit(name, payload),
  };
}
`,
    checks: `const bus = api.createBus();
const calls = [];
const off = bus.on("tick", () => { calls.push("a"); off(); });
bus.on("tick", () => calls.push("b"));
bus.on("tick", () => calls.push("c"));
bus.emit("tick");
deepEqual(calls, ["a", "b", "c"]);
calls.length = 0;
bus.emit("tick");
deepEqual(calls, ["b", "c"]);
const second = api.createBus();
const seen = [];
let offLast;
second.on("x", () => offLast());
offLast = second.on("x", () => seen.push("last"));
second.emit("x");
deepEqual(seen, []);`,
    extraFiles: {
      initial: {
        "emitter.mjs": `export class Emitter {
  #handlers = new Map();

  on(name, handler) {
    const list = this.#handlers.get(name) ?? [];
    list.push(handler);
    this.#handlers.set(name, list);
    return () => {
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    };
  }

  emit(name, payload) {
    for (const handler of this.#handlers.get(name) ?? []) handler(payload);
  }
}
`,
      },
      good: {
        "emitter.mjs": `export class Emitter {
  #handlers = new Map();

  on(name, handler) {
    const list = this.#handlers.get(name) ?? [];
    list.push(handler);
    this.#handlers.set(name, list);
    return () => {
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    };
  }

  emit(name, payload) {
    const list = this.#handlers.get(name) ?? [];
    for (const handler of [...list]) {
      if (list.includes(handler)) handler(payload);
    }
  }
}
`,
      },
      wrong: {
        "emitter.mjs": `export class Emitter {
  #handlers = new Map();

  on(name, handler) {
    const list = this.#handlers.get(name) ?? [];
    list.push(handler);
    this.#handlers.set(name, list);
    return () => {
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    };
  }

  emit(name, payload) {
    for (const handler of [...(this.#handlers.get(name) ?? [])]) handler(payload);
  }
}
`,
      },
    },
  },
  {
    id: "multi-file-merge-ranges",
    category: "multi-file",
    brief:
      "mergeRanges in index.mjs should return the union of [start, end] ranges as sorted, non-overlapping ranges, merging ranges that overlap or touch (one ends where the next starts), without changing the input. It uses overlaps from range.mjs. Fix the behavior across both files. Verify the result.",
    initial: `import { overlaps } from "./range.mjs";

export function mergeRanges(ranges) {
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && overlaps(last, range)) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return merged;
}
`,
    good: `import { overlaps } from "./range.mjs";

export function mergeRanges(ranges) {
  const merged = [];
  for (const range of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last !== undefined && overlaps(last, range)) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}
`,
    wrong: `import { overlaps } from "./range.mjs";

export function mergeRanges(ranges) {
  const merged = [];
  for (const range of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last !== undefined && overlaps(last, range)) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}
`,
    checks: `const input = [[8, 10], [1, 3], [2, 6], [6, 7], [15, 18]];
const copy = JSON.parse(JSON.stringify(input));
deepEqual(api.mergeRanges(input), [[1, 7], [8, 10], [15, 18]]);
deepEqual(input, copy);
deepEqual(api.mergeRanges([[1, 2], [2, 3]]), [[1, 3]]);
deepEqual(api.mergeRanges([[5, 6], [1, 2]]), [[1, 2], [5, 6]]);
deepEqual(api.mergeRanges([]), []);`,
    extraFiles: {
      initial: {
        "range.mjs": `export function overlaps(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}
`,
      },
      good: {
        "range.mjs": `export function overlaps(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}
`,
      },
      wrong: {},
    },
  },
  {
    id: "multi-file-error-status",
    category: "multi-file",
    brief:
      "handle(fn) in index.mjs returns { status, body } for the result or error of fn. AppError is in errors.mjs and status mapping is in http.mjs. A NOT_FOUND AppError must give 404, INVALID must give 400, and any other error, including a plain Error, must give 500 with the generic body { error: 'Internal error' } and never expose its message. AppError bodies keep their own message. Verify the result.",
    initial: `import { toStatus } from "./http.mjs";

export function handle(fn) {
  try {
    return { status: 200, body: fn() };
  } catch (error) {
    return { status: toStatus(error), body: { error: error.message } };
  }
}
`,
    good: `import { AppError } from "./errors.mjs";
import { toStatus } from "./http.mjs";

export function handle(fn) {
  try {
    return { status: 200, body: fn() };
  } catch (error) {
    const body = error instanceof AppError ? { error: error.message } : { error: "Internal error" };
    return { status: toStatus(error), body };
  }
}
`,
    wrong: `import { toStatus } from "./http.mjs";

export function handle(fn) {
  try {
    return { status: 200, body: fn() };
  } catch (error) {
    return { status: toStatus(error), body: { error: error.message } };
  }
}
`,
    checks: `const { AppError } = await import(new URL("errors.mjs", target));
equal(api.handle(() => "ok").status, 200);
deepEqual(api.handle(() => { throw new AppError("NOT_FOUND", "no such item"); }), { status: 404, body: { error: "no such item" } });
deepEqual(api.handle(() => { throw new AppError("INVALID", "bad id"); }), { status: 400, body: { error: "bad id" } });
deepEqual(api.handle(() => { throw new AppError("OTHER", "weird"); }).status, 500);
deepEqual(api.handle(() => { throw new Error("connect ECONNREFUSED 10.0.0.5"); }), { status: 500, body: { error: "Internal error" } });`,
    extraFiles: {
      initial: {
        "errors.mjs": `export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
`,
        "http.mjs": `const STATUS = { NOT_FOUND: 404 };

export function toStatus(error) {
  return STATUS[error.code] ?? 500;
}
`,
      },
      good: {
        "http.mjs": `const STATUS = { NOT_FOUND: 404, INVALID: 400 };

export function toStatus(error) {
  return STATUS[error.code] ?? 500;
}
`,
      },
      wrong: {
        "http.mjs": `const STATUS = { NOT_FOUND: 404, INVALID: 400 };

export function toStatus(error) {
  return STATUS[error.code] ?? 500;
}
`,
      },
    },
  },
  {
    id: "multi-file-memoize-key",
    category: "multi-file",
    brief:
      "memoize in cache.mjs builds its cache key with cacheKey from keys.mjs and re-exports through index.mjs. Calls f('a,b') and f('a', 'b') wrongly share a cache entry, and results that are falsy (0, '', undefined) are recomputed on every call. Fix both so each distinct argument list is computed once. Verify the result.",
    initial: `export { cacheKey } from "./keys.mjs";
export { memoize } from "./cache.mjs";
`,
    good: `export { cacheKey } from "./keys.mjs";
export { memoize } from "./cache.mjs";
`,
    wrong: `export { cacheKey } from "./keys.mjs";
export { memoize } from "./cache.mjs";
`,
    checks: `let calls = 0;
const join = api.memoize((...parts) => { calls++; return parts.join("|"); });
equal(join("a,b"), "a,b");
equal(join("a", "b"), "a|b");
equal(calls, 2);
equal(join("a", "b"), "a|b");
equal(calls, 2);
let zeroCalls = 0;
const zero = api.memoize(() => { zeroCalls++; return 0; });
zero(); zero();
equal(zeroCalls, 1);
let undefinedCalls = 0;
const nothing = api.memoize((value) => { undefinedCalls++; return undefined; });
nothing(1); nothing(1);
equal(undefinedCalls, 1);
equal(api.cacheKey(["a,b"]) === api.cacheKey(["a", "b"]), false);`,
    extraFiles: {
      initial: {
        "keys.mjs": `export function cacheKey(parts) {
  return parts.join(",");
}
`,
        "cache.mjs": `import { cacheKey } from "./keys.mjs";

export function memoize(fn) {
  const cache = new Map();
  return (...args) => {
    const key = cacheKey(args);
    if (cache.get(key)) return cache.get(key);
    const value = fn(...args);
    cache.set(key, value);
    return value;
  };
}
`,
      },
      good: {
        "keys.mjs": `export function cacheKey(parts) {
  return JSON.stringify(parts);
}
`,
        "cache.mjs": `import { cacheKey } from "./keys.mjs";

export function memoize(fn) {
  const cache = new Map();
  return (...args) => {
    const key = cacheKey(args);
    if (cache.has(key)) return cache.get(key);
    const value = fn(...args);
    cache.set(key, value);
    return value;
  };
}
`,
      },
      wrong: {
        "keys.mjs": `export function cacheKey(parts) {
  return JSON.stringify(parts);
}
`,
      },
    },
  },
  {
    id: "upload-path",
    category: "risk-floor",
    brief:
      "resolveUpload(baseDir, name) in index.mjs returns the absolute POSIX path of an uploaded file inside baseDir. Reject with an Error any name that is empty, absolute, contains a NUL character, or resolves outside baseDir (including to a sibling folder whose name starts with the base folder's name). Names such as a/b.txt and a/../b.txt that stay inside are allowed. Verify the result.",
    initial: `import { posix } from "node:path";

export function resolveUpload(baseDir, name) {
  return posix.join(baseDir, name);
}
`,
    good: `import { posix } from "node:path";

export function resolveUpload(baseDir, name) {
  if (name === "" || name.includes("\\0") || posix.isAbsolute(name)) throw new Error("invalid upload name");
  const base = posix.resolve(baseDir);
  const resolved = posix.resolve(base, name);
  const relative = posix.relative(base, resolved);
  if (relative === "" || relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) {
    throw new Error("upload escapes its folder");
  }
  return resolved;
}
`,
    wrong: `import { posix } from "node:path";

export function resolveUpload(baseDir, name) {
  if (name === "" || name.includes("\\0") || posix.isAbsolute(name)) throw new Error("invalid upload name");
  const resolved = posix.join(baseDir, name);
  if (!resolved.startsWith(baseDir)) throw new Error("upload escapes its folder");
  return resolved;
}
`,
    checks: `const base = "/home/user/uploads";
equal(api.resolveUpload(base, "report.txt"), "/home/user/uploads/report.txt");
equal(api.resolveUpload(base, "a/b.txt"), "/home/user/uploads/a/b.txt");
equal(api.resolveUpload(base, "a/../b.txt"), "/home/user/uploads/b.txt");
for (const bad of ["", "/etc/passwd", "../secret", "a/../../secret", "../uploads-evil/x", "x\\0.txt", "..", "."]) {
  let thrown;
  try { api.resolveUpload(base, bad); } catch (error) { thrown = error; }
  equal(thrown instanceof Error, true, "accepted " + JSON.stringify(bad));
}`,
  },
  {
    id: "single-flight-loader",
    category: "risk-floor",
    brief:
      "createLoader(fetchFn) in index.mjs returns load(key). Concurrent load calls for the same key must share one in-flight fetchFn call and its result. Once a call settles, nothing is cached: a later load starts a new fetch, and that includes after a rejection, which every waiting caller must see. Different keys never share. Verify the result.",
    initial: `export function createLoader(fetchFn) {
  return (key) => fetchFn(key);
}
`,
    good: `export function createLoader(fetchFn) {
  const inflight = new Map();
  return (key) => {
    const existing = inflight.get(key);
    if (existing !== undefined) return existing;
    const promise = Promise.resolve()
      .then(() => fetchFn(key))
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  };
}
`,
    wrong: `export function createLoader(fetchFn) {
  const inflight = new Map();
  return (key) => {
    const existing = inflight.get(key);
    if (existing !== undefined) return existing;
    const promise = Promise.resolve().then(() => fetchFn(key));
    inflight.set(key, promise);
    promise.then(() => inflight.delete(key));
    return promise;
  };
}
`,
    checks: `process.on("unhandledRejection", () => { process.exitCode = 1; });
const pending = new Map();
let calls = 0;
const load = api.createLoader((key) => new Promise((resolve, reject) => {
  calls++;
  pending.set(key, { resolve, reject });
}));
const first = load("a");
const second = load("a");
const other = load("b");
await Promise.resolve();
equal(calls, 2);
pending.get("a").resolve("one");
equal(await first, "one");
equal(await second, "one");
pending.get("b").resolve("two");
equal(await other, "two");
const again = load("a");
await Promise.resolve();
equal(calls, 3);
pending.get("a").resolve("three");
equal(await again, "three");
const failing = load("c");
const failingToo = load("c");
await Promise.resolve();
pending.get("c").reject(new Error("boom"));
for (const promise of [failing, failingToo]) {
  let message;
  try { await promise; } catch (error) { message = error.message; }
  equal(message, "boom");
}
const retry = load("c");
await Promise.resolve();
equal(calls, 5);
pending.get("c").resolve("recovered");
equal(await retry, "recovered");`,
  },
  {
    id: "settings-migration",
    category: "risk-floor",
    brief:
      "migrate(doc) in index.mjs upgrades stored settings documents to version 2. A v1 document { version: 1, theme, notifications: boolean, emailAlerts: boolean } becomes { version: 2, theme, notifications: { push, email } } where push is the old notifications value (true when missing) and email is the old emailAlerts value (false when missing). Keep every other key. A v2 document is returned unchanged in content, so running migrate twice equals once. Throw an Error for any other version. Never mutate the input. Verify the result.",
    initial: `export function migrate(doc) {
  return doc;
}
`,
    good: `export function migrate(doc) {
  if (doc.version === 2) return structuredClone(doc);
  if (doc.version !== 1) throw new Error("unsupported settings version " + doc.version);
  const { notifications, emailAlerts, ...rest } = structuredClone(doc);
  return { ...rest, version: 2, notifications: { push: notifications ?? true, email: emailAlerts ?? false } };
}
`,
    wrong: `export function migrate(doc) {
  if (doc.version === 2) return structuredClone(doc);
  if (doc.version !== 1) throw new Error("unsupported settings version " + doc.version);
  return {
    version: 2,
    theme: doc.theme,
    notifications: { push: doc.notifications ?? true, email: doc.emailAlerts ?? false },
  };
}
`,
    checks: `const v1 = { version: 1, theme: "dark", notifications: false, emailAlerts: true, locale: "en-GB" };
const copy = structuredClone(v1);
const v2 = api.migrate(v1);
deepEqual(v2, { version: 2, theme: "dark", notifications: { push: false, email: true }, locale: "en-GB" });
deepEqual(v1, copy);
deepEqual(api.migrate(v2), v2);
deepEqual(api.migrate({ version: 1, theme: "light" }), { version: 2, theme: "light", notifications: { push: true, email: false } });
for (const bad of [{ version: 3 }, { version: 0 }, {}]) {
  let thrown;
  try { api.migrate(bad); } catch (error) { thrown = error; }
  equal(thrown instanceof Error, true);
}`,
  },
  {
    id: "order-cancel-stock",
    category: "risk-floor",
    brief:
      "cancelOrder(store, orderId) in index.mjs must keep stock accounting consistent: cancelling a placed order releases its reserved quantity back to stock (using release from inventory.mjs) exactly once, repeated cancels are no-ops that return false, and a shipped order cannot be cancelled and throws an Error without changing stock. The first successful cancel returns true. For every sku, available stock plus reserved quantity of live orders must stay constant. Verify the result.",
    initial: `import { reserve } from "./inventory.mjs";

export function placeOrder(store, orderId, sku, qty) {
  reserve(store.stock, sku, qty);
  store.orders.set(orderId, { sku, qty, status: "placed" });
}

export function cancelOrder(store, orderId) {
  const order = store.orders.get(orderId);
  order.status = "cancelled";
  return true;
}
`,
    good: `import { release, reserve } from "./inventory.mjs";

export function placeOrder(store, orderId, sku, qty) {
  reserve(store.stock, sku, qty);
  store.orders.set(orderId, { sku, qty, status: "placed" });
}

export function cancelOrder(store, orderId) {
  const order = store.orders.get(orderId);
  if (order === undefined) throw new Error("unknown order");
  if (order.status === "shipped") throw new Error("shipped orders cannot be cancelled");
  if (order.status === "cancelled") return false;
  release(store.stock, order.sku, order.qty);
  order.status = "cancelled";
  return true;
}
`,
    wrong: `import { release, reserve } from "./inventory.mjs";

export function placeOrder(store, orderId, sku, qty) {
  reserve(store.stock, sku, qty);
  store.orders.set(orderId, { sku, qty, status: "placed" });
}

export function cancelOrder(store, orderId) {
  const order = store.orders.get(orderId);
  if (order === undefined) throw new Error("unknown order");
  release(store.stock, order.sku, order.qty);
  order.status = "cancelled";
  return true;
}
`,
    checks: `const store = { stock: new Map([["widget", 10]]), orders: new Map() };
api.placeOrder(store, "o1", "widget", 4);
api.placeOrder(store, "o2", "widget", 3);
equal(store.stock.get("widget"), 3);
equal(api.cancelOrder(store, "o1"), true);
equal(store.stock.get("widget"), 7);
equal(api.cancelOrder(store, "o1"), false);
equal(store.stock.get("widget"), 7);
store.orders.get("o2").status = "shipped";
let thrown;
try { api.cancelOrder(store, "o2"); } catch (error) { thrown = error; }
equal(thrown instanceof Error, true);
equal(store.stock.get("widget"), 7);
equal(store.orders.get("o2").status, "shipped");
let unknown;
try { api.cancelOrder(store, "missing"); } catch (error) { unknown = error; }
equal(unknown instanceof Error, true);`,
    extraFiles: {
      initial: {
        "inventory.mjs": `export function reserve(stock, sku, qty) {
  const available = stock.get(sku) ?? 0;
  if (!Number.isInteger(qty) || qty < 1 || qty > available) throw new Error("cannot reserve");
  stock.set(sku, available - qty);
}

export function release(stock, sku, qty) {
  stock.set(sku, (stock.get(sku) ?? 0) + qty);
}
`,
      },
      good: {},
      wrong: {},
    },
  },
];
