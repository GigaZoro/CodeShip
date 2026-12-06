import type { ProviderPlugin } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { comparePlugins, matchesPluginSearch, uniquePluginsById } from "./pluginsPage.logic";

const plugin = (overrides: Partial<ProviderPlugin>): ProviderPlugin => ({
  id: "frontend-design@claude-plugins-official",
  name: "frontend-design",
  marketplace: "claude-plugins-official",
  installed: true,
  enabled: false,
  removable: false,
  ...overrides,
});

describe("uniquePluginsById", () => {
  it("folds one plugin installed in two scopes into a single row", () => {
    const result = uniquePluginsById([
      plugin({ enabled: false, removable: false }),
      plugin({ enabled: true, removable: true }),
      plugin({ id: "other@claude-plugins-official", name: "other" }),
    ]);
    expect(result.map((entry) => [entry.id, entry.enabled, entry.removable])).toEqual([
      ["frontend-design@claude-plugins-official", true, true],
      ["other@claude-plugins-official", false, false],
    ]);
  });
});

describe("comparePlugins", () => {
  const installed = (id: string, overrides: Partial<ProviderPlugin> = {}) =>
    plugin({ id, name: id, version: "1.0.0", enabled: true, ...overrides });
  const count = (here: ProviderPlugin[], there: ProviderPlugin[] | null) =>
    comparePlugins(here, [{ label: "Mac", items: there }]).byKey.size;

  it("defines a difference as missing, another version or another enabled state", () => {
    const base = [installed("a@m")];
    expect(count(base, [installed("a@m")])).toBe(0);
    expect(count(base, [])).toBe(1);
    expect(count(base, [installed("a@m", { version: "1.1.0" })])).toBe(1);
    expect(count(base, [installed("a@m", { enabled: false })])).toBe(1);
    // Whether the provider lets the person remove it is not a setup difference.
    expect(count(base, [installed("a@m", { removable: true })])).toBe(0);
    expect(count(base, null)).toBe(0);
  });

  it("compares a plugin installed in two scopes as one", () => {
    const scoped = [installed("a@m", { enabled: false }), installed("a@m")];
    expect(count([installed("a@m")], scoped)).toBe(0);
  });

  it("lists plugins only the other machines have", () => {
    const comparison = comparePlugins(
      [installed("a@m")],
      [{ label: "Mac", items: [installed("a@m"), installed("b@m")] }],
    );
    expect(comparison.onlyElsewhere).toEqual([{ key: "b@m", labels: ["Mac"] }]);
  });
});

describe("matchesPluginSearch", () => {
  const formatter = plugin({ name: "alpha", description: "A formatter for prose" });

  it("matches every term across the id, names, description and marketplace", () => {
    expect(matchesPluginSearch(formatter, "formatter prose")).toBe(true);
    expect(matchesPluginSearch(formatter, "ALPHA official")).toBe(true);
    expect(matchesPluginSearch(formatter, "formatter missing")).toBe(false);
  });

  it("matches everything for a blank search", () => {
    expect(matchesPluginSearch(formatter, "  ")).toBe(true);
  });
});
