import { describe, expect, it } from "vite-plus/test";

import { accountLockfile, lockedPackages } from "./lockfile-accounting.ts";

/** A two-document pnpm 12 lockfile: the package manager's own entries, then the workspace graph. */
function lockfile(graph: ReadonlyArray<string>, options: { readonly tamper?: string } = {}) {
  const entry = (id: string) => {
    const key = id.startsWith("@") ? `'${id}'` : id;
    const integrity = id === options.tamper ? "sha512-other" : `sha512-${id}`;
    return `  ${key}:\n    resolution: {integrity: ${integrity}}\n    engines: {node: '>=18'}\n`;
  };
  return [
    "---",
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    configDependencies: {}",
    "    packageManagerDependencies:",
    "      pnpm:",
    "        specifier: 12.14.0",
    "        version: 12.14.0",
    "",
    "packages:",
    "",
    entry("pnpm@12.14.0"),
    "snapshots:",
    "",
    "  pnpm@12.14.0: {}",
    "",
    "---",
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: true",
    "",
    "packages:",
    "",
    graph.map(entry).join("\n"),
    "snapshots:",
    "",
    ...graph.map((id) => `  ${JSON.stringify(id)}: {}`),
    "",
  ].join("\n");
}

const NONE = { added: [], reverted: [], allowed: [], dropped: [], mismatched: [] };

describe("lockfile accounting", () => {
  it.each(["importer . > p", "snapshot consumer@1.0.0(peer@2.0.0) > p"])(
    "detects a downgrade on %s even when both versions stay locked",
    (edge) => {
      function graph(changed: string) {
        const direct = edge.startsWith("importer") ? changed : "1.0.1";
        const transitive = edge.startsWith("snapshot") ? changed : "1.0.1";
        return `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      p: {specifier: ^1.0.0, version: ${direct}}
  apps/old:
    dependencies:
      p: {specifier: 1.0.0, version: 1.0.0}
  apps/new:
    dependencies:
      p: {specifier: 1.0.1, version: 1.0.1}
packages:
  p@1.0.0: {resolution: {integrity: old}}
  p@1.0.1: {resolution: {integrity: new}}
  consumer@1.0.0: {resolution: {integrity: consumer}}
snapshots:
  p@1.0.0: {}
  p@1.0.1: {}
  consumer@1.0.0(peer@1.0.0):
    dependencies: {p: 1.0.0}
  consumer@1.0.0(peer@2.0.0):
    dependencies: {p: ${transitive}}
`;
      }
      const mergeBase = graph("1.0.0");
      const ours = graph("1.0.1");
      const result = accountLockfile({ mergeBase, ours, theirs: mergeBase, result: mergeBase });
      expect(result.reverted).toEqual([
        { id: "p@1.0.1", side: "ours", edge, from: "1.0.1", to: "1.0.0" },
      ]);
      expect(result.added).toEqual([]);
      expect(result.dropped).toEqual([]);
    },
  );

  it.each([
    ["1.0.0(peer@2.0.1)", "peer update"],
    ["1.0.0(patch_hash=new)(peer@2.0.0)", "patch update"],
    ["1.0.2(peer@2.0.0)", "consumer update"],
  ])("follows the consumer's snapshot across a %s resolution (%s)", (changed) => {
    const original = "1.0.0(peer@2.0.0)";
    const stable = "1.0.0(peer@1.0.0)";
    function graph(resolved: string, version: string) {
      return `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      consumer: {specifier: ^1.0.0, version: ${resolved}}
  apps/stable:
    dependencies:
      consumer: {specifier: ^1.0.0, version: ${stable}}
  apps/new:
    dependencies:
      p: {specifier: ^1.0.0, version: 1.0.1}
packages:
  p@1.0.0: {resolution: {integrity: old}}
  p@1.0.1: {resolution: {integrity: new}}
snapshots:
  consumer@${stable}:
    dependencies: {p: 1.0.0}
  consumer@${resolved}:
    dependencies: {p: ${version}}
`;
    }
    const mergeBase = graph(original, "1.0.0");
    const ours = graph(original, "1.0.1");
    const theirs = graph(changed, "1.0.0");
    expect(accountLockfile({ mergeBase, ours, theirs, result: theirs }).reverted).toEqual([
      {
        id: "p@1.0.1",
        side: "ours",
        edge: `snapshot consumer@${original} -> snapshot consumer@${changed} > p`,
        from: "1.0.1",
        to: "1.0.0",
      },
    ]);
    expect(
      accountLockfile({ mergeBase, ours, theirs, result: graph(changed, "1.0.1") }).reverted,
    ).toEqual([]);
  });

  it("accepts a held rollback only for its exact edge, side and resolution pair", () => {
    const graph = (version: string) =>
      `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      p:
        specifier: ^1.0.0
        version: ${version}
  apps/other:
    dependencies:
      p:
        specifier: ^1.0.0
        version: ${version}
`;
    const mergeBase = graph("1.0.1");
    const ours = graph("1.0.2");
    const theirs = graph("1.0.0");
    const lockfiles = { mergeBase, ours, theirs, result: theirs };
    const rollback = {
      edge: "importer . > p",
      side: "ours",
      from: "1.0.2",
      to: "1.0.0",
      hold: 1234,
    } as const;
    const result = accountLockfile(lockfiles, [rollback]);
    expect(result.allowed).toEqual([{ id: "p@1.0.2", ...rollback }]);
    expect(result.reverted).toEqual([
      { id: "p@1.0.2", edge: "importer apps/other > p", side: "ours", from: "1.0.2", to: "1.0.0" },
    ]);
    expect(() => accountLockfile(lockfiles, [{ ...rollback, to: "1.0.1" }])).toThrow(/unused/i);
    expect(accountLockfile({ mergeBase, ours, theirs, result: ours }).reverted).toEqual([]);
  });

  it("reads each document's packages, the package manager's under env:", () => {
    const locked = lockedPackages(lockfile(["@scope/a@1.0.0", "pnpm@11.0.0"]));
    expect([...locked.keys()]).toEqual(["env:pnpm@12.14.0", "@scope/a@1.0.0", "pnpm@11.0.0"]);
    expect(locked.get("@scope/a@1.0.0")).toMatchObject({
      group: "@scope/a",
      version: "1.0.0",
      resolution: '{"integrity":"sha512-@scope/a@1.0.0"}',
    });
  });

  it("finds nothing to report when the result holds each side's change", () => {
    const mergeBase = lockfile(["a@1.0.0", "b@1.0.0"]);
    const ours = lockfile(["a@1.1.0", "b@1.0.0"]);
    const theirs = lockfile(["a@1.0.0", "b@1.2.0", "c@2.0.0"]);
    const result = lockfile(["a@1.1.0", "b@1.2.0", "c@2.0.0"]);
    expect(accountLockfile({ mergeBase, ours, theirs, result })).toEqual(NONE);
  });

  it("reports what taking one side's lockfile and resolving again loses and invents", () => {
    const mergeBase = lockfile(["a@1.0.0", "b@1.0.0"]);
    const ours = lockfile(["a@1.1.0", "b@1.0.0"]);
    const theirs = lockfile(["a@1.0.0", "b@1.2.0", "c@2.0.0"]);
    // The fork's lockfile kept b at the merge base's version and resolved upstream's new c afresh.
    const result = lockfile(["a@1.1.0", "b@1.0.0", "c@2.1.0"]);
    expect(accountLockfile({ mergeBase, ours, theirs, result })).toEqual({
      added: ["c@2.1.0"],
      reverted: [{ id: "b@1.2.0", side: "theirs", result: ["b@1.0.0"] }],
      allowed: [],
      dropped: [{ id: "c@2.0.0", side: "theirs", result: ["c@2.1.0"] }],
      mismatched: [],
    });
  });

  it("tells a version replaced by a newer one or by nothing from one lowered", () => {
    const mergeBase = lockfile(["d@1.0.0", "e@1.0.0", "y@0.2.9", "z@0.3.1"]);
    const ours = lockfile(["d@1.1.0", "e@1.2.0", "y@0.5.0", "z@0.3.4"]);
    const theirs = mergeBase;
    // d left the graph, e kept 1.0.0 beside a new 2.x line, y went back to its 0.2 line, and z
    // moved on to a 0.4 line with nothing left on 0.3.
    const result = lockfile(["e@1.0.0", "e@2.0.0", "y@0.2.9", "z@0.4.0"]);
    expect(accountLockfile({ mergeBase, ours, theirs, result })).toEqual({
      added: ["e@2.0.0", "z@0.4.0"],
      reverted: [
        { id: "e@1.2.0", side: "ours", result: ["e@1.0.0", "e@2.0.0"] },
        { id: "y@0.5.0", side: "ours", result: ["y@0.2.9"] },
      ],
      allowed: [],
      dropped: [
        { id: "d@1.1.0", side: "ours", result: [] },
        { id: "z@0.3.4", side: "ours", result: ["z@0.4.0"] },
      ],
      mismatched: [],
    });
  });

  it.each([
    ["2.0.0-rc.1", "2.0.0"],
    ["2.0.0-beta.9", "2.0.0-beta.10"],
  ])("counts %s as lower than %s", (lower, higher) => {
    const mergeBase = lockfile([`p@${lower}`]);
    const ours = lockfile([`p@${higher}`]);
    const result = lockfile([`p@${lower}`]);
    expect(accountLockfile({ mergeBase, ours, theirs: mergeBase, result }).reverted).toEqual([
      { id: `p@${higher}`, side: "ours", result: [`p@${lower}`] },
    ]);
  });

  it("reports one version that two lockfiles resolve to different code", () => {
    const mergeBase = lockfile(["a@1.0.0"]);
    const result = lockfile(["a@1.0.0"], { tamper: "a@1.0.0" });
    expect(accountLockfile({ mergeBase, ours: mergeBase, theirs: mergeBase, result })).toEqual({
      ...NONE,
      mismatched: [
        {
          id: "a@1.0.0",
          resolutions: {
            mergeBase: '{"integrity":"sha512-a@1.0.0"}',
            ours: '{"integrity":"sha512-a@1.0.0"}',
            theirs: '{"integrity":"sha512-a@1.0.0"}',
            result: '{"integrity":"sha512-other"}',
          },
        },
      ],
    });
  });

  it("detects a downgrade when a dependency moves to a new consumer or replaces a consumer, without flagging unchanged older edges", () => {
    const movedImporter = (
      importers: string,
      packages: ReadonlyArray<string>,
      snapshots: Readonly<Record<string, string>> = {},
    ) => `lockfileVersion: '9.0'
importers:
${importers}
packages:
${packages.map((id) => `  ${id}: {resolution: {integrity: sha512-${id}}}`).join("\n")}
snapshots:
${packages.map((id) => (snapshots[id] ? `  ${id}:\n    ${snapshots[id]}` : `  ${id}: {}`)).join("\n")}
`;
    // Case 1: apps/c still locks 1.0.1 while upstream moved apps/a -> packages/b at 1.0.0.
    const base1 = movedImporter(
      `  apps/a:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}\n  apps/c:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.0"],
    );
    const ours1 = movedImporter(
      `  apps/a:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.1}\n  apps/c:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.1}`,
      ["p@1.0.1"],
    );
    const theirs1 = movedImporter(
      `  packages/b:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}\n  apps/c:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.0"],
    );
    const result1 = movedImporter(
      `  packages/b:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}\n  apps/c:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.1}`,
      ["p@1.0.0", "p@1.0.1"],
    );
    const r1 = accountLockfile({ mergeBase: base1, ours: ours1, theirs: theirs1, result: result1 });
    expect(r1.reverted).toEqual([
      { id: "p@1.0.1", edge: "importer packages/b > p", side: "ours", from: "1.0.1", to: "1.0.0" },
    ]);
    // Can be explicitly allowed with --allow.
    const allowed1 = accountLockfile(
      { mergeBase: base1, ours: ours1, theirs: theirs1, result: result1 },
      [{ edge: "importer packages/b > p", side: "ours", from: "1.0.1", to: "1.0.0", hold: 99 }],
    );
    expect(allowed1.reverted).toEqual([]);
    expect(allowed1.allowed).toEqual([
      {
        id: "p@1.0.1",
        edge: "importer packages/b > p",
        side: "ours",
        from: "1.0.1",
        to: "1.0.0",
        hold: 99,
      },
    ]);

    // Case 2: nothing else locks 1.0.1 after apps/a moves to packages/b at 1.0.0.
    const base2 = movedImporter(
      `  apps/a:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.0"],
    );
    const ours2 = movedImporter(
      `  apps/a:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.1}`,
      ["p@1.0.1"],
    );
    const theirs2 = movedImporter(
      `  packages/b:\n    dependencies:\n      p: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.0"],
    );
    const r2 = accountLockfile({ mergeBase: base2, ours: ours2, theirs: theirs2, result: theirs2 });
    expect(r2.reverted).toEqual([
      { id: "p@1.0.1", edge: "importer packages/b > p", side: "ours", from: "1.0.1", to: "1.0.0" },
    ]);
    expect(r2.dropped).toEqual([]);

    // Case 3: upstream replaces consumer snapshot c with d, and both depend on p.
    const base3 = movedImporter(
      `  .:\n    dependencies:\n      c: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.0", "c@1.0.0"],
      { "c@1.0.0": "dependencies: {p: 1.0.0}" },
    );
    const ours3 = movedImporter(
      `  .:\n    dependencies:\n      c: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.1", "c@1.0.0"],
      { "c@1.0.0": "dependencies: {p: 1.0.1}" },
    );
    const theirs3 = movedImporter(
      `  .:\n    dependencies:\n      d: {specifier: ^1.0.0, version: 1.0.0}`,
      ["p@1.0.0", "d@1.0.0"],
      { "d@1.0.0": "dependencies: {p: 1.0.0}" },
    );
    const r3 = accountLockfile({ mergeBase: base3, ours: ours3, theirs: theirs3, result: theirs3 });
    expect(r3.reverted).toEqual([
      { id: "p@1.0.1", edge: "snapshot d@1.0.0 > p", side: "ours", from: "1.0.1", to: "1.0.0" },
    ]);
    expect(r3.dropped).toEqual([]);

    // Legitimate removal: apps/modern stops using jose@6.2.17 while unchanged apps/legacy keeps jose@6.2.2.
    const base4 = movedImporter(
      `  apps/modern:\n    dependencies:\n      jose: {specifier: ^6.2.0, version: 6.2.15}\n  apps/legacy:\n    dependencies:\n      jose: {specifier: 6.2.2, version: 6.2.2}`,
      ["jose@6.2.15", "jose@6.2.2"],
    );
    const ours4 = movedImporter(
      `  apps/modern:\n    dependencies:\n      jose: {specifier: ^6.2.0, version: 6.2.17}\n  apps/legacy:\n    dependencies:\n      jose: {specifier: 6.2.2, version: 6.2.2}`,
      ["jose@6.2.17", "jose@6.2.2"],
    );
    const theirs4 = movedImporter(
      `  apps/legacy:\n    dependencies:\n      jose: {specifier: 6.2.2, version: 6.2.2}`,
      ["jose@6.2.2"],
    );
    const r4 = accountLockfile({ mergeBase: base4, ours: ours4, theirs: theirs4, result: theirs4 });
    expect(r4.reverted).toEqual([]);
    expect(r4.dropped).toEqual([{ id: "jose@6.2.17", side: "ours", result: ["jose@6.2.2"] }]);
  });

  it("refuses a lockfile that still has conflict markers", () => {
    const conflicted = `${lockfile(["a@1.0.0"])}<<<<<<< HEAD\n  a@1.1.0:\n=======\n>>>>>>> upstream\n`;
    expect(() => lockedPackages(conflicted)).toThrow(/conflict markers/);
  });
});
