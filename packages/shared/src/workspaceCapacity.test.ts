// @effect-diagnostics nodeBuiltinImport:off - Holds the claims' own lock files from outside.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type * as FileLocks from "./fileLocks.ts";
import { claimWorkspaceCapacity, type WorkspaceClaims } from "./workspaceCapacity.ts";

const fileLocks = vi.hoisted(() => ({ asked: () => {} }));
vi.mock("./fileLocks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof FileLocks>();
  return {
    ...actual,
    tryLockFile: (file: string, timeoutMs?: number) => {
      const lock = actual.tryLockFile(file, timeoutMs);
      fileLocks.asked();
      return lock;
    },
  };
});

const demand = (peakBytes: number, freeBytes = 10) => [
  { id: "disk", freeBytes, peakBytes, rollbackBytes: 1 },
];
const releaseAll = (claims: WorkspaceClaims) =>
  Promise.all(Array.from(claims.values(), (claim) => claim.release()));

describe("claimWorkspaceCapacity", () => {
  let root: string;
  let folder: string;
  beforeEach(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-workspace-capacity-"));
    folder = NodePath.join(root, "claims");
  });
  afterEach(() => NodeFSP.rm(root, { recursive: true, force: true }));

  /** Another process at the gate: SQLite keeps two connections apart the same way. */
  const holdGate = async () => {
    await NodeFSP.mkdir(folder);
    const gate = new NodeSqlite.DatabaseSync(NodePath.join(folder, "gate"));
    gate.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    const asked = new Promise<void>((resolve) => (fileLocks.asked = resolve));
    return { asked, open: () => gate.close() };
  };

  it("leaves the thread free while another process has the gate", async () => {
    const gate = await holdGate();
    const claims: WorkspaceClaims = new Map();
    const claim = claimWorkspaceCapacity(demand(4), claims, folder, new Map());
    await gate.asked;
    expect(claims.size).toBe(0);
    gate.open();
    expect(await claim).toBeNull();
    expect(claims.size).toBe(1);
    await releaseAll(claims);
  });

  it("publishes nothing for a claim abandoned at the gate", async () => {
    const gate = await holdGate();
    const abandoned: WorkspaceClaims = new Map();
    const controller = new AbortController();
    const claim = claimWorkspaceCapacity(
      demand(9),
      abandoned,
      folder,
      new Map(),
      controller.signal,
    );
    await gate.asked;
    controller.abort();
    gate.open();
    await expect(claim).rejects.toThrow("aborted");
    expect(abandoned.size).toBe(0);
    const next: WorkspaceClaims = new Map();
    expect(await claimWorkspaceCapacity(demand(9), next, folder, new Map())).toBeNull();
    await releaseAll(next);
  });

  it.each([{ ledger: "shared" }, { ledger: "private" }])(
    "admits only what fits among simultaneous claims ($ledger ledger)",
    async ({ ledger }) => {
      const shared = ledger === "shared" ? folder : undefined;
      const local = new Map<string, number>();
      const holders: ReadonlyArray<WorkspaceClaims> = [new Map(), new Map(), new Map()];
      const results = await Promise.all(
        holders.map((claims) => claimWorkspaceCapacity(demand(4), claims, shared, local)),
      );
      expect(results.map((refusal) => refusal?.reservedBytes ?? null)).toEqual([null, null, 14]);
      expect(holders.map((claims) => claims.size)).toEqual([1, 1, 0]);
      await releaseAll(holders[0]!);
      expect(await claimWorkspaceCapacity(demand(4), holders[2]!, shared, local)).toBeNull();
      await Promise.all(holders.map(releaseAll));
    },
  );

  it.each([{ ledger: "shared" }, { ledger: "private" }])(
    "charges one holder's simultaneous claims once, at the largest ($ledger ledger)",
    async ({ ledger }) => {
      const shared = ledger === "shared" ? folder : undefined;
      const local = new Map<string, number>();
      const claims: WorkspaceClaims = new Map();
      const results = await Promise.all(
        [4, 8, 2].map((bytes) => claimWorkspaceCapacity(demand(bytes), claims, shared, local)),
      );
      expect(results).toEqual([null, null, null]);
      const refusal = await claimWorkspaceCapacity(demand(4), new Map(), shared, local);
      expect(refusal?.reservedBytes).toBe(9 + 4);
      await releaseAll(claims);
      expect(await claimWorkspaceCapacity(demand(9), undefined, shared, local)).toBeNull();
    },
  );

  it("fails when the claims folder is a file", async () => {
    await NodeFSP.writeFile(folder, "");
    await expect(claimWorkspaceCapacity(demand(4), new Map(), folder, new Map())).rejects.toThrow();
  });
});
