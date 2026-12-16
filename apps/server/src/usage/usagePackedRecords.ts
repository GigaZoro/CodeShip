// @effect-diagnostics nodeBuiltinImport:off - One row's synchronous deflate, between the packing pass's yields.
import * as NodeZlib from "node:zlib";

import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { decodeRecordBatch, encodeRecordBatch, type CachedFile } from "./usageScanCache.ts";

export interface PackedRecordStats {
  readonly count: number;
  readonly latestMs: number;
}

interface PackedRecords {
  readonly stats: PackedRecordStats;
  readonly bytes: Uint8Array;
  decoded: readonly UsageRecord[] | undefined;
}

const packedRows = new WeakMap<CachedFile, PackedRecords>();
let decodes = 0;

/** Times this process decoded packed records; a request that reads only unpacked rows adds none. */
export const packedRecordDecodes = (): number => decodes;

/** The count and latest time of a packed row's records, read without decoding them. */
export const packedRecordStats = (entry: CachedFile): PackedRecordStats | undefined =>
  packedRows.get(entry)?.stats;

/**
 * A copy of the row that holds its records deflated in the saved record format, a fraction of
 * their decoded size, and decodes them when something first reads them. A spread of the copy is a
 * plain row again. Rows whose history makes every summary read their records stay plain.
 */
export function packRecords(entry: CachedFile): CachedFile | undefined {
  if (
    packedRows.has(entry) ||
    entry.superseded !== undefined ||
    entry.peerTails !== undefined ||
    entry.peerTailGroups !== undefined
  ) {
    return undefined;
  }
  const { records, provider, ...rest } = entry;
  if (
    records.length === 0 ||
    records.some(
      (record) => record.provider !== provider || record.unresolvedServiceTierTurnId !== undefined,
    )
  ) {
    return undefined;
  }
  const batch = encodeRecordBatch(records);
  // A record the saved format cannot carry keeps its row plain, so reading a packed row never fails.
  if (decodeRecordBatch(batch, provider) === null) return undefined;
  const packed: PackedRecords = {
    stats: {
      count: records.length,
      latestMs: records.reduce((latest, record) => Math.max(latest, record.timestampMs), -Infinity),
    },
    // zlib returns a view into a larger output chunk; the copy keeps only the packed bytes.
    bytes: new Uint8Array(NodeZlib.deflateRawSync(batch)),
    decoded: undefined,
  };
  const row: CachedFile = {
    ...rest,
    provider,
    get records() {
      if (packed.decoded !== undefined) return packed.decoded;
      decodes += 1;
      const decoded = decodeRecordBatch(
        NodeZlib.inflateRawSync(packed.bytes).toString("utf8"),
        provider,
      );
      if (decoded === null) throw new Error("Packed transcript usage records did not decode.");
      packed.decoded = decoded;
      return decoded;
    },
  };
  packedRows.set(row, packed);
  return row;
}

/** Drops a packed row's decoded records until something reads them again. */
export function releaseRecords(entry: CachedFile): boolean {
  const packed = packedRows.get(entry);
  if (packed?.decoded === undefined) return false;
  packed.decoded = undefined;
  return true;
}
