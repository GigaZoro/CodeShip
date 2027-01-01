// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - worker and file watch callbacks append outside any fiber.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const WRITE_STALL_MS = 30_000;

export type CrashStream = "samples" | "events" | "incidents";

export interface CrashStoreLimits {
  /** Largest size of each stream on disk; together they bound the recorder. */
  readonly maxBytes: Readonly<Record<CrashStream, number>>;
  readonly segmentBytes: number;
  readonly segmentMs: number;
  readonly maxAgeMs: number;
  /** Records held for a disk that does not answer; past this the oldest are dropped. */
  readonly maxWaitingBytes: number;
}

const CRASH_STORE_LIMITS: CrashStoreLimits = {
  maxBytes: { samples: 189_000_000, events: 9_000_000, incidents: 1_000_000 },
  segmentBytes: 1_000_000,
  segmentMs: 3_600_000,
  maxAgeMs: 7 * 86_400_000,
  maxWaitingBytes: 8_000_000,
};

interface Segment {
  readonly file: string;
  readonly startedAt: number;
  bytes: number;
}

interface WaitingRecord {
  readonly stream: CrashStream;
  readonly line: string;
  readonly bytes: number;
  readonly atMs: number;
}

/**
 * An NDJSON ring buffer in append-only segments. One server owns the state directory, so one
 * process writes it; the oldest segments go before a write would pass a stream's limit.
 *
 * `append` only queues: a disk that held a synchronous write stopped the whole server for as long.
 * A kill can lose what is still queued, which is nothing while the disk answers.
 */
export async function openCrashStore(
  directory: string,
  options: {
    readonly limits?: CrashStoreLimits | undefined;
    readonly captureWrite?: () => ((elapsedMs: number) => void) | undefined;
    readonly onError?: ((error: unknown) => void) | undefined;
  } = {},
) {
  const limits = options.limits ?? CRASH_STORE_LIMITS;
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const segments: Record<CrashStream, Segment[]> = { samples: [], events: [], incidents: [] };
  for (const name of await NodeFSP.readdir(directory)) {
    const match = /^(samples|events|incidents)-(\d+)\.ndjson$/.exec(name);
    if (match === null) continue;
    const file = NodePath.join(directory, name);
    segments[match[1] as CrashStream].push({
      file,
      startedAt: Number(match[2]),
      bytes: (await NodeFSP.stat(file)).size,
    });
  }
  for (const list of Object.values(segments)) list.sort((a, b) => a.startedAt - b.startedAt);
  // A kill can tear the last line, so a restart never appends to an old segment.
  const active: Partial<Record<CrashStream, Segment>> = {};

  const write = async ({ stream, line, bytes, atMs }: WaitingRecord) => {
    const limit = limits.maxBytes[stream];
    const list = segments[stream];
    let current = list.at(-1);
    if (
      current === undefined ||
      active[stream] !== current ||
      current.bytes + bytes > limits.segmentBytes ||
      atMs - current.startedAt >= limits.segmentMs
    ) {
      const startedAt = Math.max(atMs, (current?.startedAt ?? 0) + 1);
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
      const expired = atMs - oldest.startedAt > limits.maxAgeMs;
      if (!expired && total + bytes <= limit) break;
      if (oldest === current && !expired) break;
      await NodeFSP.rm(oldest.file, { force: true });
      total -= oldest.bytes;
      list.shift();
    }
    if (list.at(-1) !== current) {
      list.push(current);
      current.bytes = 0;
    }
    // A segment alone over a small limit starts over.
    if (current.bytes + bytes > limit) {
      await NodeFSP.rm(current.file, { force: true });
      current.bytes = 0;
    }
    await NodeFSP.appendFile(current.file, line, { mode: 0o600 });
    current.bytes += bytes;
  };

  const waiting: WaitingRecord[] = [];
  let waitingBytes = 0;
  let slowestWriteMs = 0;
  let draining: Promise<void> | undefined;
  const drain = async () => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      waitingBytes -= next.bytes;
      const startedAt = performance.now();
      let report = options.captureWrite?.();
      const stalled = () => {
        const notify = report;
        report = undefined;
        notify?.(Math.round(performance.now() - startedAt));
      };
      const deadline = report && setTimeout(stalled, WRITE_STALL_MS + 1).unref();
      try {
        await write(next);
      } catch (error) {
        options.onError?.(error);
      }
      if (deadline) clearTimeout(deadline);
      const elapsedMs = performance.now() - startedAt;
      if (elapsedMs > WRITE_STALL_MS) stalled();
      slowestWriteMs = Math.max(slowestWriteMs, elapsedMs);
    }
    draining = undefined;
  };

  const append = (stream: CrashStream, record: object, nowMs: number) => {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes > Math.min(limits.maxBytes[stream], limits.segmentBytes)) return;
    waiting.push({ stream, line, bytes, atMs: nowMs });
    waitingBytes += bytes;
    if (waitingBytes > limits.maxWaitingBytes) {
      options.onError?.(new Error("the disk is too slow; dropped the oldest waiting records"));
      while (waitingBytes > limits.maxWaitingBytes && waiting.length > 1) {
        waitingBytes -= waiting.shift()!.bytes;
      }
    }
    draining ??= drain();
  };

  /** Resolves once every record appended so far is on disk or was given up. */
  const flush = () => draining ?? Promise.resolve();

  /** The longest write since the last call: a slow disk no longer shows up as a stall. */
  const takeSlowestWriteMs = () => {
    const slowest = slowestWriteMs;
    slowestWriteMs = 0;
    return Math.round(slowest);
  };

  /** Newest first. Torn or foreign lines are skipped. */
  const recent = async (
    stream: CrashStream,
    count: number,
    predicate?: (record: unknown) => boolean,
    maxScan = 5_000,
  ): Promise<unknown[]> => {
    await flush();
    const files = segments[stream].map((segment) => segment.file);
    const records: unknown[] = [];
    let scanned = 0;
    for (
      let index = files.length - 1;
      index >= 0 && records.length < count && scanned < maxScan;
      index--
    ) {
      let text: string;
      try {
        text = await NodeFSP.readFile(files[index]!, "utf8");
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

  return { append, flush, recent, takeSlowestWriteMs };
}

export type CrashStore = Awaited<ReturnType<typeof openCrashStore>>;
