// @effect-diagnostics nodeBuiltinImport:off - synchronous appends keep records that a kill follows.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type CrashStream = "samples" | "events" | "incidents";

export interface CrashStoreLimits {
  /** Largest size of each stream on disk; together they bound the recorder. */
  readonly maxBytes: Readonly<Record<CrashStream, number>>;
  readonly segmentBytes: number;
  readonly segmentMs: number;
  readonly maxAgeMs: number;
}

const CRASH_STORE_LIMITS: CrashStoreLimits = {
  maxBytes: { samples: 189_000_000, events: 9_000_000, incidents: 1_000_000 },
  segmentBytes: 1_000_000,
  segmentMs: 3_600_000,
  maxAgeMs: 7 * 86_400_000,
};

interface Segment {
  readonly file: string;
  readonly startedAt: number;
  bytes: number;
}

/**
 * An NDJSON ring buffer in append-only segments. One server owns the state directory, so one
 * process writes it; the oldest segments go before a write would pass a stream's limit.
 */
export function makeCrashStore(directory: string, limits: CrashStoreLimits = CRASH_STORE_LIMITS) {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const segments: Record<CrashStream, Segment[]> = { samples: [], events: [], incidents: [] };
  for (const name of NodeFS.readdirSync(directory)) {
    const match = /^(samples|events|incidents)-(\d+)\.ndjson$/.exec(name);
    if (match === null) continue;
    const file = NodePath.join(directory, name);
    segments[match[1] as CrashStream].push({
      file,
      startedAt: Number(match[2]),
      bytes: NodeFS.statSync(file).size,
    });
  }
  for (const list of Object.values(segments)) list.sort((a, b) => a.startedAt - b.startedAt);
  // A kill can tear the last line, so a restart never appends to an old segment.
  const active: Partial<Record<CrashStream, Segment>> = {};

  const append = (stream: CrashStream, record: object, nowMs: number) => {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    const limit = limits.maxBytes[stream];
    if (bytes > Math.min(limit, limits.segmentBytes)) return;
    const list = segments[stream];
    let current = list.at(-1);
    if (
      current === undefined ||
      active[stream] !== current ||
      current.bytes + bytes > limits.segmentBytes ||
      nowMs - current.startedAt >= limits.segmentMs
    ) {
      const startedAt = Math.max(nowMs, (current?.startedAt ?? 0) + 1);
      current = {
        file: NodePath.join(directory, `${stream}-${startedAt}.ndjson`),
        startedAt,
        bytes: 0,
      };
      list.push(current);
      active[stream] = current;
    }
    let total = list.reduce((sum, segment) => sum + segment.bytes, 0);
    while (list.length > 0) {
      const oldest = list[0]!;
      const expired = nowMs - oldest.startedAt > limits.maxAgeMs;
      if (!expired && total + bytes <= limit) break;
      if (oldest === current && !expired) break;
      NodeFS.rmSync(oldest.file, { force: true });
      total -= oldest.bytes;
      list.shift();
    }
    if (list.at(-1) !== current) {
      list.push(current);
      current.bytes = 0;
    }
    // A segment alone over a small limit starts over.
    if (current.bytes + bytes > limit) {
      NodeFS.rmSync(current.file, { force: true });
      current.bytes = 0;
    }
    NodeFS.appendFileSync(current.file, line, { mode: 0o600 });
    current.bytes += bytes;
  };

  /** Newest first. Torn or foreign lines are skipped. */
  const recent = (
    stream: CrashStream,
    count: number,
    predicate?: (record: unknown) => boolean,
    maxScan = 5_000,
  ): unknown[] => {
    const records: unknown[] = [];
    let scanned = 0;
    for (
      let index = segments[stream].length - 1;
      index >= 0 && records.length < count && scanned < maxScan;
      index--
    ) {
      let text: string;
      try {
        text = NodeFS.readFileSync(segments[stream][index]!.file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (
        let line = lines.length - 1;
        line >= 0 && records.length < count && scanned < maxScan;
        line--
      ) {
        if (lines[line] === "") continue;
        try {
          const parsed = JSON.parse(lines[line]!);
          scanned++;
          if (predicate === undefined || predicate(parsed)) records.push(parsed);
        } catch {}
      }
    }
    return records;
  };

  return { append, recent };
}

export type CrashStore = ReturnType<typeof makeCrashStore>;
