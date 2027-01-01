// @effect-diagnostics nodeBuiltinImport:off - scans the app's source files on disk.
// @test-input ./**/*.{ts,tsx,css}
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SRC = import.meta.dirname;
const INFINITE_ANIMATION =
  /(?:animation(?:-iteration-count)?|animationIterationCount|--animate-[\w-]+)\s*:[^;{}]*\binfinite\b|\banimate-\[[^\]]*infinite[^\]]*\]|\biterations\s*:\s*(?:Infinity|Number\.POSITIVE_INFINITY)\b/g;
// Tailwind's own looping utilities ship with a literal `infinite`.
const TAILWIND_LOOPS = ["spin", "ping", "pulse", "bounce"] as const;
const COMMENT = /\/\*[\s\S]*?\*\/|(?<![:"'\w])\/\/[^\n]*/g;

/** Loops must repeat `var(--continuous-iterations)` times, so motion levels and the pause stop them. */
function ungatedAnimations(source: string): string[] {
  return [...source.matchAll(INFINITE_ANIMATION)].map(([match]) => match);
}

function ungatedTailwindLoops(source: string, css: string): string[] {
  return TAILWIND_LOOPS.filter(
    (name) =>
      new RegExp(`(?<![\\w-])animate-${name}(?![\\w-])`).test(source) &&
      !new RegExp(`--animate-${name}:[^;]*var\\(--continuous-iterations\\)`).test(css),
  ).map((name) => `animate-${name}`);
}

function sourceFiles(dir: string): string[] {
  return NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(css|tsx?)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("motion gate", () => {
  it("flags a loop that ignores the motion level", () => {
    expect(ungatedAnimations(".x { animation: spin 1s linear infinite; }")).toHaveLength(1);
    expect(ungatedAnimations("--animate-glow: glow 2s infinite;")).toHaveLength(1);
    expect(ungatedAnimations('style={{ animationIterationCount: "infinite" }}')).toHaveLength(1);
    expect(ungatedAnimations('className="animate-[spin_1s_linear_infinite]"')).toHaveLength(1);
    expect(ungatedAnimations("el.animate(frames, { iterations: Infinity })")).toHaveLength(1);
    expect(
      ungatedAnimations(".x { animation: spin 1s linear var(--continuous-iterations); }"),
    ).toEqual([]);
    expect(ungatedTailwindLoops('className="animate-ping"', "")).toEqual(["animate-ping"]);
    expect(ungatedAnimations("/* animation: x 1s infinite; */".replace(COMMENT, ""))).toEqual([]);
  });

  it("gates every loop in the web app", () => {
    const css = NodeFS.readFileSync(NodePath.join(SRC, "index.css"), "utf8");
    const failures = sourceFiles(SRC).flatMap((path) => {
      const source = NodeFS.readFileSync(path, "utf8").replace(COMMENT, "");
      return [...ungatedAnimations(source), ...ungatedTailwindLoops(source, css)].map(
        (match) => `${NodePath.relative(SRC, path)}: ${match}`,
      );
    });
    expect(failures).toEqual([]);
  });
});
