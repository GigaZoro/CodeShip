// @effect-diagnostics nodeBuiltinImport:off - reads the stylesheet whose looping motion this guards.
import * as NodeFS from "node:fs";
import { expect, it } from "vite-plus/test";

const css = NodeFS.readFileSync(new URL("./index.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

// Looping animations live in index.css and loop through the shorthand; other stylesheets are out of scope.
// The compositor animates these without a repaint; anything else repaints each frame it loops.
const COMPOSITED = new Set(["transform", "translate", "scale", "rotate", "opacity"]);
const TIMING = "animation-timing-function";

function keyframeBodies(source: string): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const match of source.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
    let depth = 1;
    let index = match.index + match[0].length;
    while (depth > 0 && index < source.length) {
      if (source[index] === "{") depth += 1;
      if (source[index] === "}") depth -= 1;
      index += 1;
    }
    bodies.set(match[1]!, source.slice(match.index + match[0].length, index - 1));
  }
  return bodies;
}

function loopingKeyframes(source: string): Set<string> {
  const names = new Set<string>();
  for (const [, value] of source.matchAll(/(?:animation|--animate-[\w-]+)\s*:\s*([^;]+);/g)) {
    // Loops repeat var(--continuous-iterations), which is infinite unless motion is lowered.
    if (!/\binfinite\b|var\(--continuous-iterations\)/.test(value!)) continue;
    for (const name of value!.match(/[a-z][\w-]*/g) ?? []) names.add(name);
  }
  return names;
}

it("loops only compositor-friendly properties, so live rows never repaint while a tool is silent", () => {
  const bodies = keyframeBodies(css);
  const looping = [...loopingKeyframes(css)].filter((name) => bodies.has(name));
  expect(looping.length).toBeGreaterThan(0);
  const repainting = looping.flatMap((name) =>
    [...bodies.get(name)!.matchAll(/([a-z-]+)\s*:/g)]
      .map(([, property]) => property!)
      .filter((property) => property !== TIMING && !COMPOSITED.has(property))
      .map((property) => `${name}: ${property}`),
  );
  expect(repainting).toEqual([]);
});
