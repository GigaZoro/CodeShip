import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { makeRatchet } from "../ratchet.ts";
import { calleeName, importBinding, unwrapExpression } from "../utils.ts";

const FILE_SYSTEM_MODULES = new Set(["node:fs", "fs"]);
const SQLITE_MODULE = "node:sqlite";

const ratchet = makeRatchet(
  "no-sync-disk-io-in-server",
  "Synchronous file calls and database opens allowed per repository path",
);

/** The module a callee comes from: `NodeFS.statSync` through its namespace, `statSync` through its own import. */
const calleeModule = (sourceCode: SourceCode, callee: ESTree.Node): string | undefined => {
  const root = callee.type === "MemberExpression" ? unwrapExpression(callee.object) : undefined;
  const name = root === undefined ? callee : Option.getOrUndefined(root);
  if (name === undefined) return undefined;
  return Option.getOrUndefined(importBinding(sourceCode, name as ESTree.Node))?.source;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow synchronous file calls and SQLite opens in code the server runs; a slow disk then stops every client.",
    },
    schema: ratchet.schema,
  },
  create(context) {
    const { sourceCode } = context;
    const found: ESTree.Node[] = [];
    let firstNode: ESTree.Node | undefined;

    const nameFrom = (callee: ESTree.Node, modules: ReadonlySet<string>): string | undefined => {
      const source = calleeModule(sourceCode, callee);
      return source !== undefined && modules.has(source)
        ? Option.getOrUndefined(calleeName(sourceCode, callee))
        : undefined;
    };

    return {
      Program(node) {
        firstNode = node;
      },
      CallExpression(node) {
        if (nameFrom(node.callee, FILE_SYSTEM_MODULES)?.endsWith("Sync")) found.push(node);
      },
      NewExpression(node) {
        if (nameFrom(node.callee, new Set([SQLITE_MODULE])) === "DatabaseSync") found.push(node);
      },
      "Program:exit"() {
        const allowed = ratchet.allowance(context.options, context.filename);
        if (found.length > allowed) {
          for (const node of found) {
            context.report({
              node,
              message: `Do not wait for the disk on the server's thread: a busy disk held calls like this for up to 39 s, and every client waited with them. Use the FileSystem service or node:fs/promises, and for SQLite NodeSqliteClient with writerWorker: true. This file has ${found.length} synchronous disk calls; no-sync-disk-io-in-server.baseline.json allows ${allowed}.`,
            });
          }
          return;
        }
        if (found.length < allowed && firstNode !== undefined) {
          context.report({
            node: firstNode,
            message: `This file now has ${found.length} synchronous disk calls, but no-sync-disk-io-in-server.baseline.json still allows ${allowed}. Lower it so the count cannot grow back: run node scripts/lint-baseline.ts no-sync-disk-io-in-server.`,
          });
        }
      },
    };
  },
});
