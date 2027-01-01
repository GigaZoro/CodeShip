// @test-input ./**/*.ts
// @test-input ../../../../../packages/provider-*/src/**/*.ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

it.effect("every provider command_execution emitter records supplied cwd", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
    const walkTsFiles = (dir: string): Effect.Effect<Array<string>> =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectory(dir).pipe(Effect.orDie);
        const found: Array<string> = [];
        for (const entry of entries) {
          const full = path.join(dir, entry);
          const stat = yield* fs.stat(full).pipe(Effect.orDie);
          if (stat.type === "Directory") {
            found.push(...(yield* walkTsFiles(full)));
          } else if (
            entry.endsWith(".ts") &&
            !entry.endsWith(".test.ts") &&
            !entry.endsWith(".spec.ts")
          ) {
            found.push(full);
          }
        }
        return found;
      });
    const scanRoots = [path.join(repoRoot, "apps/server/src/orchestration-v2/Adapters")];
    for (const entry of yield* fs.readDirectory(path.join(repoRoot, "packages"))) {
      if (!entry.startsWith("provider-")) continue;
      const srcDir = path.join(repoRoot, "packages", entry, "src");
      if (yield* fs.exists(srcDir)) scanRoots.push(srcDir);
    }
    const candidateFiles: Array<string> = [];
    for (const root of scanRoots) {
      candidateFiles.push(...(yield* walkTsFiles(root)));
    }
    const extractEnclosingObjectLiteral = (source: string, matchIndex: number): string => {
      let depth = 0;
      let start = -1;
      for (let i = matchIndex; i >= 0; i -= 1) {
        const ch = source[i]!;
        if (ch === "}") depth += 1;
        else if (ch === "{") {
          if (depth === 0) {
            start = i;
            break;
          }
          depth -= 1;
        }
      }
      expect(start, `enclosing object start at ${matchIndex}`).toBeGreaterThanOrEqual(0);
      let outDepth = 0;
      for (let i = start; i < source.length; i += 1) {
        const ch = source[i]!;
        if (ch === "{") outDepth += 1;
        else if (ch === "}") {
          outDepth -= 1;
          if (outDepth === 0) return source.slice(start, i + 1);
        }
      }
      return source.slice(start);
    };
    let checkedLiterals = 0;
    for (const file of candidateFiles) {
      const rel = path.relative(repoRoot, file).replaceAll("\\", "/");
      const content = yield* fs.readFileString(file);
      for (const match of content.matchAll(/type:\s*"command_execution",/gu)) {
        const literal = extractEnclosingObjectLiteral(content, match.index);
        expect(literal, `${rel}@${match.index}`).toMatch(/\bcwd\b/u);
        checkedLiterals += 1;
      }
    }
    expect(checkedLiterals).toBeGreaterThanOrEqual(10);
  }).pipe(Effect.provide(NodeServices.layer)),
);
