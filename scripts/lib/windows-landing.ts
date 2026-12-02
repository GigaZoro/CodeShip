export function shardFiles(files: readonly string[], index: number, count: number) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count)
    throw new Error("Invalid Windows shard");
  return [...files].sort().filter((_, position) => position % count === index - 1);
}
