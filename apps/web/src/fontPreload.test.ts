// @effect-diagnostics nodeBuiltinImport:off -- Tests inspect vite preload output and bundled license files on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { HtmlTagDescriptor, IndexHtmlTransformContext } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

import {
  devFontPreloadHref,
  fontPreloadPlugin,
  resolveBundleFontPreloadHrefs,
} from "../vite/fontPreload";

const WEB_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

describe("fontPreloadPlugin", () => {
  it("injects preload links only for the critical Latin variable woff2 assets in build output", () => {
    const plugin = fontPreloadPlugin();
    const configResolved = plugin.configResolved as (config: {
      base: string;
      root: string;
    }) => void;
    configResolved({ base: "/", root: WEB_ROOT });

    const bundle = {
      "assets/inter-cyrillic-wght-normal-1111.woff2": {
        type: "asset",
        fileName: "assets/inter-cyrillic-wght-normal-1111.woff2",
        originalFileNames: [
          "node_modules/@fontsource-variable/inter/files/inter-cyrillic-wght-normal.woff2",
        ],
      },
      "assets/inter-latin-wght-normal-aaaa.woff2": {
        type: "asset",
        fileName: "assets/inter-latin-wght-normal-aaaa.woff2",
        originalFileNames: [
          "node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
        ],
      },
      "assets/jetbrains-mono-cyrillic-wght-normal-2222.woff2": {
        type: "asset",
        fileName: "assets/jetbrains-mono-cyrillic-wght-normal-2222.woff2",
        originalFileNames: [
          "node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-cyrillic-wght-normal.woff2",
        ],
      },
      "assets/jetbrains-mono-latin-wght-normal-bbbb.woff2": {
        type: "asset",
        fileName: "assets/jetbrains-mono-latin-wght-normal-bbbb.woff2",
        originalFileNames: [
          "node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
        ],
      },
    };

    expect(resolveBundleFontPreloadHrefs(bundle, "/subpath")).toEqual([
      "/subpath/assets/inter-latin-wght-normal-aaaa.woff2",
      "/subpath/assets/jetbrains-mono-latin-wght-normal-bbbb.woff2",
    ]);

    const transform = plugin.transformIndexHtml as (
      html: string,
      ctx: Partial<IndexHtmlTransformContext>,
    ) => HtmlTagDescriptor[];
    const tags = transform("<html><head></head></html>", {
      bundle: bundle as unknown as NonNullable<IndexHtmlTransformContext["bundle"]>,
    });

    expect(tags).toEqual([
      {
        tag: "link",
        attrs: {
          rel: "preload",
          as: "font",
          type: "font/woff2",
          crossorigin: true,
          href: "/assets/inter-latin-wght-normal-aaaa.woff2",
        },
        injectTo: "head",
      },
      {
        tag: "link",
        attrs: {
          rel: "preload",
          as: "font",
          type: "font/woff2",
          crossorigin: true,
          href: "/assets/jetbrains-mono-latin-wght-normal-bbbb.woff2",
        },
        injectTo: "head",
      },
    ]);
  });

  it("maps dev font paths inside or outside the Vite root to the matching served URL", () => {
    expect(
      devFontPreloadHref(
        "/repo/apps/web/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
        "/repo/apps/web",
        "/",
      ),
    ).toBe("/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");

    expect(
      devFontPreloadHref(
        "/repo/node_modules/.pnpm/@fontsource-variable+inter@5.3.0/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
        "/repo/apps/web",
        "/",
      ),
    ).toBe(
      "/@fs/repo/node_modules/.pnpm/@fontsource-variable+inter@5.3.0/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    );
  });
});

describe("bundled font OFL-1.1 license files", () => {
  it("ships verbatim OFL-1.1 license files matching the installed font packages", async () => {
    const pairs = [
      {
        bundled: NodePath.join(WEB_ROOT, "public/licenses/Inter-OFL.txt"),
        upstream: NodePath.join(WEB_ROOT, "node_modules/@fontsource-variable/inter/LICENSE"),
      },
      {
        bundled: NodePath.join(WEB_ROOT, "public/licenses/JetBrainsMono-OFL.txt"),
        upstream: NodePath.join(
          WEB_ROOT,
          "node_modules/@fontsource-variable/jetbrains-mono/LICENSE",
        ),
      },
    ];

    for (const pair of pairs) {
      const [bundledText, upstreamText] = await Promise.all([
        NodeFSP.readFile(pair.bundled, "utf8"),
        NodeFSP.readFile(pair.upstream, "utf8"),
      ]);
      expect(bundledText).toContain("SIL OPEN FONT LICENSE Version 1.1");
      expect(bundledText).toBe(upstreamText);
    }
  });
});
