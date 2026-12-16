// @effect-diagnostics nodeBuiltinImport:off - Vite loads the scheduler before the Effect runtime and package installation.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const SERVER_DURATIONS_PATH = "apps/server/src/testUtils/shardWeights.json";
export type ServerDurations = Record<string, Partial<Record<NodeJS.Platform, number>>>;

export function readServerDurations(root: string): ServerDurations {
  const path = NodePath.join(root, SERVER_DURATIONS_PATH);
  if (!NodeFS.existsSync(path)) return {};
  const rows: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  if (!rows || typeof rows !== "object" || Array.isArray(rows))
    throw new Error("Invalid server durations");
  for (const [file, row] of Object.entries(rows)) {
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      Object.values(row).some((ms) => typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1)
    )
      throw new Error(`Invalid server duration for ${file}`);
  }
  return rows as ServerDurations;
}

export function medianMs(samples: readonly number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round((sorted[mid]! + sorted[sorted.length - 1 - mid]!) / 2);
}

export function serverDurationMs(rows: ServerDurations, platform: NodeJS.Platform) {
  // Until a host has its own sample, use the Linux distribution. An empty table gives equal loads.
  const values = Object.values(rows);
  const host = values.some((row) => row[platform] !== undefined) ? platform : "linux";
  const samples = values.flatMap((row) => row[host] ?? []);
  const typical = samples.length ? medianMs(samples) : 1;
  return (key: string) => rows[key.replaceAll("\\", "/")]?.[host] ?? typical;
}

// Stable sort preserves the caller's deterministic order for equal durations.
export function balanceByDuration<T extends { weight: number }>(
  items: readonly T[],
  count: number,
) {
  const shards = Array.from({ length: count }, () => ({ items: new Array<T>(), load: 0 }));
  for (const item of items.toSorted((a, b) => b.weight - a.weight)) {
    const shard = shards.reduce((best, next) => (next.load < best.load ? next : best));
    shard.items.push(item);
    shard.load += item.weight;
  }
  return shards.map((shard) => shard.items);
}

export function shardFiles<T>(
  files: readonly T[],
  index: number,
  count: number,
  table: ServerDurations,
  platform: NodeJS.Platform,
  path: (file: T) => string,
) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count)
    throw new Error("Invalid test shard");
  const duration = serverDurationMs(table, platform);
  const ordered = files
    .map((file) => {
      const key = path(file).replaceAll("\\", "/");
      return { file, key, weight: duration(key) };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return balanceByDuration(ordered, count)[index - 1]!.map(({ file }) => file);
}
