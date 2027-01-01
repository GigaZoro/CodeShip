// @effect-diagnostics nodeBuiltinImport:off -- a synchronous source scan with no Effect runtime.
// @test-input ./**/*.ts
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const SRC_ROOT = import.meta.dirname;
const FORK_PATTERN = /\b(?:Effect\.)?fork(?:Detach|Daemon|In|Scoped|Child)\b/g;
const CLOSE_PATTERN = /\bScope\.close\(/;
const AWAITED_MARKER = "scope-close-awaited:";

function sourceFiles(dir: string): string[] {
  return NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.(?:test|testkit)\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** The statement around `position`: bracket-balanced, bounded by `;` or the enclosing bracket. */
function enclosingStatement(text: string, position: number): { start: number; end: number } {
  let depth = 0;
  let start = position;
  for (; start > 0; start--) {
    const char = text[start - 1]!;
    if (")]}".includes(char)) depth++;
    else if ("([{".includes(char)) {
      if (depth === 0) {
        // `receiver.pipe(fork)`: the receiver is part of the forked statement.
        if (char === "(" && text.slice(0, start - 1).endsWith(".pipe")) {
          start -= ".pipe".length;
          continue;
        }
        break;
      }
      depth--;
    } else if (char === ";" && depth === 0) break;
  }
  depth = 0;
  let end = position;
  for (; end < text.length; end++) {
    const char = text[end]!;
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) {
      if (depth === 0) break;
      depth--;
    } else if (char === ";" && depth === 0) break;
  }
  return { start, end };
}

// Closing a scope that is already closing returns at once, and a forked fiber outlives the scope
// that started it unless something awaits it. A close inside a forked statement therefore needs a
// `scope-close-awaited: <who waits and how>` comment, so the owner's close is known to wait for it.
describe("Scope.close inside a forked fiber", () => {
  it("names who awaits it", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const text = NodeFS.readFileSync(file, "utf8");
      for (const fork of text.matchAll(FORK_PATTERN)) {
        const { start, end } = enclosingStatement(text, fork.index);
        const statement = text.slice(start, end);
        const lead = text.slice(Math.max(0, start - 400), start);
        if (!CLOSE_PATTERN.test(statement)) continue;
        if (statement.includes(AWAITED_MARKER) || lead.includes(AWAITED_MARKER)) continue;
        const line = text.slice(0, fork.index).split("\n").length;
        offenders.push(`${NodePath.relative(SRC_ROOT, file)}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
