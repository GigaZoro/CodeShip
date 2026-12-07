import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { parseAllDocuments } from "yaml";

type Side = "ours" | "theirs";
type Lockfiles = Record<"mergeBase" | Side | "result", string>;

interface LockedPackage {
  readonly id: string;
  readonly group: string;
  readonly version: string;
  readonly resolution: string;
}

interface DependencyEdge {
  readonly id: string;
  readonly group: string;
  readonly version: string;
  readonly reference: string;
  readonly snapshot: string;
}

interface Consumer {
  readonly label: string;
  readonly dependencies: ReadonlyMap<string, DependencyEdge>;
}

interface EdgeReversal {
  readonly id: string;
  readonly edge: string;
  readonly side: Side;
  readonly from: string;
  readonly to: string;
}

interface DroppedPackage {
  readonly id: string;
  readonly side: Side;
  readonly result: ReadonlyArray<string>;
}

export interface RollbackAllowance extends Omit<EdgeReversal, "id"> {
  readonly hold: number;
}

interface LockfileAccount {
  readonly added: ReadonlyArray<string>;
  readonly reverted: ReadonlyArray<EdgeReversal | DroppedPackage>;
  readonly allowed: ReadonlyArray<EdgeReversal & { readonly hold: number }>;
  readonly dropped: ReadonlyArray<DroppedPackage>;
  readonly mismatched: ReadonlyArray<{
    readonly id: string;
    readonly resolutions: Partial<Lockfiles>;
  }>;
}

const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "configDependencies",
  "packageManagerDependencies",
] as const;
const SIDES = ["ours", "theirs"] as const;
const PACKAGE_REFERENCE = /^((?:@[^/]+\/)?[^@/:]+)@(.+)$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function mapping(value: unknown, field: string): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error(`pnpm-lock.yaml: expected a mapping for ${field}.`);
}

function section(value: unknown, field: string) {
  return Object.entries(value === undefined ? {} : mapping(value, field));
}

function lockedPackage(prefix: string, key: string, value: unknown): LockedPackage {
  const parsed = PACKAGE_REFERENCE.exec(key);
  if (!parsed) throw new Error(`pnpm-lock.yaml: ${key} is not <name>@<version>.`);
  const [, name, version] = parsed;
  const resolution = mapping(value, key).resolution;
  const entries = section(resolution, `${key}.resolution`).toSorted(([a], [b]) =>
    a.localeCompare(b),
  );
  return {
    id: `${prefix}${key}`,
    group: `${prefix}${name}`,
    version: version!,
    resolution: JSON.stringify(Object.fromEntries(entries)),
  };
}

function dependencyEdge(prefix: string, name: string, reference: string): DependencyEdge {
  const [resolved = ""] = reference.split("(", 1);
  const alias = PACKAGE_REFERENCE.exec(resolved.replace(/^npm:/, ""));
  const group = `${prefix}${alias?.[1] ?? name}`;
  const version = alias?.[2] ?? resolved;
  const id = `${group}@${version}`;
  return { id, group, version, reference, snapshot: id + reference.slice(resolved.length) };
}

function readConsumers(
  target: Map<string, Consumer>,
  prefix: string,
  kind: "importer" | "snapshot",
  consumers: ReadonlyArray<[string, unknown]>,
) {
  for (const [consumer, value] of consumers) {
    const label = `${prefix}${kind} ${consumer}`;
    const fields = mapping(value, consumer);
    const dependencies = new Map<string, DependencyEdge>();
    for (const field of DEPENDENCY_SECTIONS) {
      for (const [name, dependency] of section(fields[field], `${consumer}.${field}`)) {
        const edge = `${label} > ${name}`;
        const reference = kind === "importer" ? mapping(dependency, edge).version : dependency;
        if (typeof reference !== "string") {
          throw new Error(`pnpm-lock.yaml: missing resolved version for ${edge}.`);
        }
        const previous = dependencies.get(name);
        if (previous && previous.reference !== reference) {
          throw new Error(`pnpm-lock.yaml: conflicting resolutions for ${edge}.`);
        }
        dependencies.set(name, dependencyEdge(prefix, name, reference));
      }
    }
    target.set(prefix + consumer, { label, dependencies });
  }
}

function readLockfile(lockfile: string) {
  if (/^(?:<{7}|>{7}|={7})(?: |$)/m.test(lockfile)) {
    throw new Error("pnpm-lock.yaml still has conflict markers; resolve them before accounting.");
  }
  const packages = new Map<string, LockedPackage>();
  const importerGraph = new Map<string, Consumer>();
  const snapshots = new Map<string, Consumer>();
  for (const document of parseAllDocuments(lockfile, { schema: "failsafe" })) {
    if (document.errors.length > 0) throw document.errors[0];
    const lock = mapping(document.toJS({ maxAliasCount: 0 }), "lockfile");
    if (lock.lockfileVersion !== "9.0") {
      throw new Error(
        `pnpm-lock.yaml: unsupported lockfile version ${String(lock.lockfileVersion)}.`,
      );
    }
    const importers = section(lock.importers, "importers");
    const root = importers.find(([name]) => name === ".")?.[1];
    const rootFields = root === undefined ? {} : mapping(root, "importers[.]");
    const prefix =
      "configDependencies" in rootFields || "packageManagerDependencies" in rootFields
        ? "env:"
        : "";
    for (const [key, value] of section(lock.packages, "packages")) {
      const entry = lockedPackage(prefix, key, value);
      packages.set(entry.id, entry);
    }
    readConsumers(importerGraph, prefix, "importer", importers);
    readConsumers(snapshots, prefix, "snapshot", section(lock.snapshots, "snapshots"));
  }
  return { packages, importers: importerGraph, snapshots };
}

export function lockedPackages(lockfile: string) {
  return readLockfile(lockfile).packages;
}

type Lock = ReturnType<typeof readLockfile>;

function compareVersions(result: string, parent: string) {
  if (SEMVER.test(result) && SEMVER.test(parent)) return compareSemverVersions(result, parent);
}

interface ConsumerPair {
  readonly before: Consumer;
  readonly after: Consumer;
  readonly original: Consumer | undefined;
}

function pairedConsumers(
  before: ReadonlyMap<string, Consumer>,
  after: ReadonlyMap<string, Consumer>,
  base: ReadonlyMap<string, Consumer>,
  renames?: ReadonlyMap<string, string>,
) {
  const pairs: Array<ConsumerPair> = [];
  for (const [key, consumer] of before) {
    const nextKey = renames?.get(key) ?? key;
    const next = after.get(nextKey);
    if (next)
      pairs.push({ before: consumer, after: next, original: base.get(key) ?? base.get(nextKey) });
  }
  return pairs;
}

function compareConsumer(
  { before, after, original }: ConsumerPair,
  locks: { base: Lock; parent: Lock; result: Lock },
  side: Side,
  append: (pair: ConsumerPair) => void,
  pairedEdges: Set<string>,
  report: (reversal: EdgeReversal) => void,
) {
  const label = before.label === after.label ? before.label : `${before.label} -> ${after.label}`;
  for (const [name, previous] of before.dependencies) {
    const next = after.dependencies.get(name);
    if (!next) continue;
    pairedEdges.add(`${after.label} > ${name}`);
    const baseEdge = original?.dependencies.get(name);
    const samePackage = previous.group === next.group;
    const order = samePackage ? compareVersions(next.version, previous.version) : undefined;
    const lowered =
      order === undefined
        ? next.reference === baseEdge?.reference && previous.id !== baseEdge.id
        : order < 0;
    if (lowered) {
      report({
        id: previous.id,
        edge: `${label} > ${name}`,
        side,
        from: previous.reference,
        to: next.reference,
      });
    }
    if (!samePackage) continue;
    const previousSnapshot = locks.parent.snapshots.get(previous.snapshot);
    const nextSnapshot = locks.result.snapshots.get(next.snapshot);
    if (previousSnapshot && nextSnapshot) {
      append({
        before: previousSnapshot,
        after: nextSnapshot,
        original: baseEdge && locks.base.snapshots.get(baseEdge.snapshot),
      });
    }
  }
}

function newlyLockedByGroup(base: Lock, parent: Lock) {
  const baseIds = new Set<string>(base.packages.keys());
  for (const consumer of [...base.importers.values(), ...base.snapshots.values()]) {
    for (const edge of consumer.dependencies.values()) baseIds.add(edge.id);
  }
  const byGroup = new Map<string, Map<string, { readonly id: string; readonly version: string }>>();
  const add = (group: string, id: string, version: string) => {
    if (baseIds.has(id)) return;
    let groupMap = byGroup.get(group);
    if (!groupMap) {
      groupMap = new Map();
      byGroup.set(group, groupMap);
    }
    groupMap.set(id, { id, version });
  };
  for (const entry of parent.packages.values()) add(entry.group, entry.id, entry.version);
  for (const consumer of [...parent.importers.values(), ...parent.snapshots.values()]) {
    for (const edge of consumer.dependencies.values()) add(edge.group, edge.id, edge.version);
  }
  return byGroup;
}

function highestNewer(
  next: DependencyEdge,
  candidates: ReadonlyMap<string, { readonly id: string; readonly version: string }>,
  base: Lock,
) {
  const nextLine = releaseLine(next.version);
  const higher = [...candidates.values()].filter(
    (locked) => (compareVersions(next.version, locked.version) ?? 0) < 0,
  );
  if (higher.length === 0) return null;
  const sameLine =
    nextLine === null ? [] : higher.filter((locked) => releaseLine(locked.version) === nextLine);
  const pool = sameLine.length > 0 ? sameLine : base.packages.has(next.id) ? higher : [];
  if (pool.length === 0) return null;
  return pool.toSorted(
    (a, b) => compareVersions(b.version, a.version) ?? b.id.localeCompare(a.id),
  )[0]!;
}

function edgeReversals(
  locks: { base: Lock; parent: Lock; result: Lock },
  side: Side,
  importerRenames: ReadonlyMap<string, string> | undefined,
) {
  const { base, parent, result } = locks;
  const queue = [
    ...pairedConsumers(parent.importers, result.importers, base.importers, importerRenames),
    ...pairedConsumers(parent.snapshots, result.snapshots, base.snapshots),
  ];
  const visited = new Set<string>();
  const pairedEdges = new Set<string>();
  const reverted = new Map<string, EdgeReversal>();
  const recordReversal = (record: EdgeReversal) => {
    reverted.set(JSON.stringify([record.edge, record.from, record.to]), record);
  };
  // Follow the actual dependency path so a new snapshot key does not pair with an unrelated peer context.
  for (const pair of queue) {
    const id = JSON.stringify([pair.before.label, pair.after.label, pair.original?.label]);
    if (visited.has(id)) continue;
    visited.add(id);
    compareConsumer(pair, locks, side, (next) => queue.push(next), pairedEdges, recordReversal);
  }
  // Also catch a newly locked version downgraded on a consumer or dependency edge that this side lacked.
  const newlyLocked = newlyLockedByGroup(base, parent);
  if (newlyLocked.size > 0) {
    for (const consumer of [...result.importers.values(), ...result.snapshots.values()]) {
      for (const [name, next] of consumer.dependencies) {
        const edge = `${consumer.label} > ${name}`;
        if (pairedEdges.has(edge)) continue;
        const candidates = newlyLocked.get(next.group);
        if (!candidates) continue;
        const higher = highestNewer(next, candidates, base);
        if (!higher) continue;
        recordReversal({
          id: higher.id,
          edge,
          side,
          from: higher.version,
          to: next.reference,
        });
      }
    }
  }
  return [...reverted.values()];
}

function releaseLine(version: string) {
  const parsed = SEMVER.test(version) ? parseSemver(version) : null;
  if (parsed === null) return null;
  return parsed.major === 0 ? `0.${parsed.minor}` : String(parsed.major);
}

/** Fallback for package records without an incoming dependency edge. */
function orphanWasLowered(entry: LockedPackage, result: ReadonlyArray<LockedPackage>, base: Lock) {
  const line = releaseLine(entry.version);
  if (line === null)
    return result.length > 0 && result.every((other) => base.packages.has(other.id));
  const sameLine = result.filter((other) => releaseLine(other.version) === line);
  const compared = sameLine.length > 0 ? sameLine : result;
  return (
    compared.length > 0 &&
    compared.every((other) => (compareVersions(other.version, entry.version) ?? 0) < 0)
  );
}

function missingPackages(
  locks: Record<keyof Lockfiles, Lock>,
  edgeReverts: ReadonlyArray<EdgeReversal>,
) {
  const resultGroups = Map.groupBy(locks.result.packages.values(), (entry) => entry.group);
  const reverted: Array<DroppedPackage> = [];
  const dropped: Array<DroppedPackage> = [];
  for (const side of SIDES) {
    const consumers = [...locks[side].importers.values(), ...locks[side].snapshots.values()];
    const referenced = new Set(
      consumers.flatMap((consumer) =>
        Array.from(consumer.dependencies.values(), (edge) => edge.id),
      ),
    );
    const accounted = new Set(
      edgeReverts.filter((edge) => edge.side === side).map((edge) => edge.id),
    );
    for (const entry of locks[side].packages.values()) {
      if (
        locks.mergeBase.packages.has(entry.id) ||
        locks.result.packages.has(entry.id) ||
        accounted.has(entry.id)
      )
        continue;
      const result = resultGroups.get(entry.group) ?? [];
      const record = { id: entry.id, side, result: result.map((other) => other.id).toSorted() };
      if (!referenced.has(entry.id) && orphanWasLowered(entry, result, locks.mergeBase)) {
        reverted.push(record);
      } else {
        dropped.push(record);
      }
    }
  }
  return { reverted, dropped };
}

function mismatchedPackages(locks: Record<keyof Lockfiles, Lock>) {
  const ids = new Set(Object.values(locks).flatMap((lock) => [...lock.packages.keys()]));
  return [...ids].flatMap((id) => {
    const resolutions = Object.fromEntries(
      Object.entries(locks).flatMap(([name, lock]) => {
        const entry = lock.packages.get(id);
        return entry === undefined ? [] : [[name, entry.resolution]];
      }),
    );
    return new Set(Object.values(resolutions)).size > 1 ? [{ id, resolutions }] : [];
  });
}

function sameRollback(record: EdgeReversal, allowance: RollbackAllowance) {
  return (
    record.edge === allowance.edge &&
    record.side === allowance.side &&
    record.from === allowance.from &&
    record.to === allowance.to
  );
}

export function parseRollbackAllowance(text: string): RollbackAllowance {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("--allow needs a JSON object with edge, side, from, to and hold.");
  }
  const { edge, side, from, to, hold } = parsed as Record<string, unknown>;
  if (
    typeof edge !== "string" ||
    (side !== "ours" && side !== "theirs") ||
    typeof from !== "string" ||
    typeof to !== "string" ||
    typeof hold !== "number" ||
    !Number.isSafeInteger(hold) ||
    hold <= 0
  ) {
    throw new Error(
      "--allow needs edge, side (ours or theirs), from, to and a positive ADO hold ID.",
    );
  }
  return { edge, side, from, to, hold };
}

export function accountLockfile(
  lockfiles: Lockfiles,
  allowances: ReadonlyArray<RollbackAllowance> = [],
  importerRenames: Partial<Record<Side, ReadonlyMap<string, string>>> = {},
): LockfileAccount {
  const locks = {
    mergeBase: readLockfile(lockfiles.mergeBase),
    ours: readLockfile(lockfiles.ours),
    theirs: readLockfile(lockfiles.theirs),
    result: readLockfile(lockfiles.result),
  };
  const added = [...locks.result.packages.keys()].filter(
    (id) => !locks.ours.packages.has(id) && !locks.theirs.packages.has(id),
  );
  const byId = (a: { readonly id: string }, b: { readonly id: string }) => a.id.localeCompare(b.id);
  const edgeReverts = SIDES.flatMap((side) =>
    edgeReversals(
      { base: locks.mergeBase, parent: locks[side], result: locks.result },
      side,
      importerRenames[side],
    ),
  ).toSorted((a, b) => byId(a, b) || a.edge.localeCompare(b.edge));
  const pending = [...edgeReverts];
  const allowed = allowances.map((allowance) => {
    const index = pending.findIndex((record) => sameRollback(record, allowance));
    if (index < 0)
      throw new Error(`Unused rollback allowance for ${allowance.edge} (AB#${allowance.hold}).`);
    return { ...pending.splice(index, 1)[0]!, hold: allowance.hold };
  });
  const { dropped, reverted } = missingPackages(locks, edgeReverts);
  return {
    added: added.toSorted(),
    reverted: [...pending, ...reverted].toSorted(byId),
    allowed: allowed.toSorted(byId),
    dropped: dropped.toSorted(byId),
    mismatched: mismatchedPackages(locks).toSorted(byId),
  };
}
