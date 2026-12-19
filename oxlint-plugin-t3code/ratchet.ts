// @effect-diagnostics nodeBuiltinImport:off - oxlint rules run synchronously and read their baseline file once.
import * as NodeFS from "node:fs";

type Grandfathered = Readonly<Record<string, number>>;

/**
 * A ratchet rule allows each file the findings its `rules/<rule>.baseline.json` lists, or its `grandfathered`
 * option when given; `node scripts/lint-baseline.ts <rule>` rewrites the file.
 */
export const makeRatchet = (rule: string, allowanceDescription: string) => {
  let baseline: Grandfathered | undefined;
  const loadBaseline = (): Grandfathered =>
    (baseline ??= JSON.parse(
      NodeFS.readFileSync(new URL(`./rules/${rule}.baseline.json`, import.meta.url), "utf8"),
    ) as Grandfathered);

  const readGrandfathered = (options: ReadonlyArray<unknown>): Grandfathered => {
    const [first] = options;
    if (typeof first === "object" && first !== null && "grandfathered" in first) {
      return first.grandfathered as Grandfathered;
    }
    return loadBaseline();
  };

  return {
    schema: [
      {
        type: "object" as const,
        properties: {
          grandfathered: {
            type: "object" as const,
            description: `${allowanceDescription}; defaults to ${rule}.baseline.json.`,
            additionalProperties: { type: "number" as const },
          },
        },
        additionalProperties: false,
      },
    ],
    /** Files are keyed by their repository path, matched as a suffix so the rule works from any cwd. */
    allowance(options: ReadonlyArray<unknown>, filename: string): number {
      const normalized = filename.replaceAll("\\", "/");
      for (const [path, count] of Object.entries(readGrandfathered(options))) {
        if (normalized === path || normalized.endsWith(`/${path}`)) return count;
      }
      return 0;
    },
  };
};
