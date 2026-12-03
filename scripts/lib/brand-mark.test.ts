// @effect-diagnostics nodeBuiltinImport:off - A synchronous repository scan keeps this guard a plain assertion.
// @test-input ../../assets/*/app-icon.icon/Assets/text.svg
// @test-input ../../assets/prod/logo.svg
// @test-input ../../apps/mobile/assets/widget/T3Mark.svg
// @test-input ../../apps/web/index.html
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { BRAND_MARK_CUTS } from "@t3tools/shared/brandMark";
import { describe, expect, it } from "vite-plus/test";

import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { brandMarkSvgOutputs } from "./brand-mark.ts";

// The static boot splash cannot import a module, so it carries its own copy of the mark.
const STATIC_COPIES = new Set(["apps/web/index.html"]);

const repositoryRoot = NodePath.resolve(import.meta.dirname, "../..");

describe("brand mark sources", () => {
  it("keeps every generated mark SVG current", () => {
    for (const [relativePath, svg] of brandMarkSvgOutputs()) {
      expect(
        NodeFS.readFileSync(NodePath.join(repositoryRoot, relativePath), "utf8"),
        relativePath,
      ).toBe(svg);
    }
  });

  it("keeps the boot splash copy equal to the mark", () => {
    const html = NodeFS.readFileSync(NodePath.join(repositoryRoot, "apps/web/index.html"), "utf8");
    expect(html).toContain(BRAND_MARK_CUTS.standard);
  });

  it("keeps the mark geometry in one module", () => {
    const owners = new Set<string>();
    for (const path of Object.values(BRAND_MARK_CUTS)) {
      const files = NodeChildProcess.execFileSync(
        "git",
        ["grep", "--untracked", "-l", "-F", path, "--", ":!docs/release-notes.md"],
        {
          cwd: repositoryRoot,
          encoding: "utf8",
          maxBuffer: GIT_OUTPUT_MAX_BYTES,
        },
      );
      for (const file of files.split("\n").filter(Boolean)) {
        if (!brandMarkSvgOutputs().has(file) && !STATIC_COPIES.has(file)) owners.add(file);
      }
    }
    expect([...owners]).toEqual(["packages/shared/src/brandMark.ts"]);
  });
});
