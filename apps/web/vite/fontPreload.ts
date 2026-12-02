// @effect-diagnostics nodeBuiltinImport:off -- Vite config runs before any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import type { HtmlTagDescriptor, Plugin } from "vite-plus";

const PRELOADED_FONTS = [
  {
    packageSpecifier: "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    assetBaseName: "inter-latin-wght-normal",
  },
  {
    packageSpecifier:
      "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
    assetBaseName: "jetbrains-mono-latin-wght-normal",
  },
] as const;

interface BundleAssetLike {
  readonly type: string;
  readonly fileName: string;
  readonly originalFileNames?: ReadonlyArray<string>;
}

function normalizeBase(base: string): string {
  return base.endsWith("/") ? base : `${base}/`;
}

export function devFontPreloadHref(filePath: string, root: string, base: string): string {
  const normalizedBase = normalizeBase(base);
  const normalizedPath = filePath.replaceAll("\\", "/");
  const normalizedRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return `${normalizedBase}${normalizedPath.slice(normalizedRoot.length + 1)}`;
  }
  return `${normalizedBase}@fs/${normalizedPath.replace(/^\/+/, "")}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesBundleAsset(asset: BundleAssetLike, assetBaseName: string): boolean {
  if (asset.type !== "asset") return false;
  const suffix = `/${assetBaseName}.woff2`;
  if (asset.originalFileNames?.some((name) => name.replaceAll("\\", "/").endsWith(suffix))) {
    return true;
  }
  const fileNamePattern = new RegExp(`(?:^|/)${escapeRegExp(assetBaseName)}(?:-[^/]+)?\\.woff2$`);
  return fileNamePattern.test(asset.fileName);
}

export function resolveBundleFontPreloadHrefs(
  bundle: Readonly<Record<string, BundleAssetLike>>,
  base: string,
): ReadonlyArray<string> {
  const normalizedBase = normalizeBase(base);
  const assets = Object.values(bundle);
  const hrefs: string[] = [];
  for (const font of PRELOADED_FONTS) {
    const matched = assets.find((asset) => matchesBundleAsset(asset, font.assetBaseName));
    if (matched) {
      hrefs.push(`${normalizedBase}${matched.fileName.replace(/^\/+/, "")}`);
    }
  }
  return hrefs;
}

export function fontPreloadTags(hrefs: ReadonlyArray<string>): HtmlTagDescriptor[] {
  return hrefs.map((href) => ({
    tag: "link",
    attrs: {
      rel: "preload",
      as: "font",
      type: "font/woff2",
      crossorigin: true,
      href,
    },
    injectTo: "head",
  }));
}

export function fontPreloadPlugin(): Plugin {
  const requireFromHere = NodeModule.createRequire(import.meta.url);
  let base = "/";
  let root = "";

  return {
    name: "t3code:font-preload",
    configResolved(config) {
      base = config.base;
      root = config.root;
    },
    transformIndexHtml(_html, ctx) {
      if (ctx.bundle) {
        return fontPreloadTags(
          resolveBundleFontPreloadHrefs(
            ctx.bundle as unknown as Readonly<Record<string, BundleAssetLike>>,
            base,
          ),
        );
      }
      if (ctx.server) {
        const hrefs = PRELOADED_FONTS.flatMap((font) => {
          try {
            const resolved = NodeFS.realpathSync(requireFromHere.resolve(font.packageSpecifier));
            return [devFontPreloadHref(resolved, root || ctx.server!.config.root, base)];
          } catch {
            return [];
          }
        });
        return fontPreloadTags(hrefs);
      }
      return [];
    },
  };
}
