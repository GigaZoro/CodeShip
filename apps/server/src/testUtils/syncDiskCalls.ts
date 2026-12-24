// @effect-diagnostics nodeBuiltinImport:off - Replaces Node's own synchronous file functions.
import type * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";

type AnyFunction = (...args: ReadonlyArray<unknown>) => unknown;

const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
const functionsOf = (target: object, names: ReadonlyArray<string>) =>
  Object.entries(Object.getOwnPropertyDescriptors(target)).filter(
    (entry): entry is [string, { value: AnyFunction }] =>
      names.includes(entry[0]) && typeof entry[1].value === "function",
  );

/** Follows every link in a path. The part that does not exist yet keeps its name. */
const realPath = (path: string): string => {
  if (fs.existsSync(path)) return fs.realpathSync.native(path);
  const parent = NodePath.dirname(path);
  return parent === path ? path : NodePath.join(realPath(parent), NodePath.basename(path));
};

/**
 * Names each synchronous file call and SQLite database this thread uses on a path that starts with
 * `prefix` while the scope is open. Such a call stops the server for as long as the disk holds it.
 */
export const recordSyncDiskCalls = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const calls: string[] = [];
      // SQLite names a database by its real path, which the prefix does not match behind a link.
      // Both spellings keep a closing separator, which leaves out a sibling with a longer name.
      const closing = prefix.endsWith(NodePath.sep) ? NodePath.sep : "";
      const spellings = [prefix, NodePath.join(realPath(prefix), closing)];
      const record = (name: string, target: unknown) => {
        const path = String(target);
        const spelling = spellings.find((start) => path.startsWith(start));
        if (spelling !== undefined) calls.push(`${name} ${prefix}${path.slice(spelling.length)}`);
      };
      const originalFs = functionsOf(
        fs,
        Object.keys(fs).filter((name) => name.endsWith("Sync")),
      );
      for (const [name, { value: original }] of originalFs) {
        const recording: AnyFunction = (...args) => {
          record(name, args[0]);
          return original(...args);
        };
        Object.assign(fs, { [name]: Object.assign(recording, original) });
      }
      // Module imports of node:sqlite keep the class they loaded, but every importer shares its prototype.
      const database = NodeSqlite.DatabaseSync.prototype;
      const originalDatabase = functionsOf(database, ["exec", "prepare", "close"]);
      for (const [name, { value: original }] of originalDatabase) {
        const recording = function (
          this: NodeSqlite.DatabaseSync,
          ...args: ReadonlyArray<unknown>
        ) {
          if (this.isOpen) record(`DatabaseSync.${name}`, this.location());
          return Reflect.apply(original, this, args);
        };
        Object.defineProperty(database, name, { value: recording });
      }
      NodeModule.syncBuiltinESMExports();
      return { calls, originalFs, database, originalDatabase };
    }),
    ({ originalFs, database, originalDatabase }) =>
      Effect.sync(() => {
        for (const [name, descriptor] of originalFs) Object.defineProperty(fs, name, descriptor);
        for (const [name, descriptor] of originalDatabase) {
          Object.defineProperty(database, name, descriptor);
        }
        NodeModule.syncBuiltinESMExports();
      }),
  ).pipe(Effect.map(({ calls }): ReadonlyArray<string> => calls));
