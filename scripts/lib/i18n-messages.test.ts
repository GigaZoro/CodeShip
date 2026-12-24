// @effect-diagnostics nodeBuiltinImport:off - Unit tests for synchronous i18n message extraction.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";

import { collectSourceMessages, sourceFileMessages } from "./i18n-messages.ts";

const keysOf = (text: string) => sourceFileMessages("View.tsx", text).map(({ key }) => key);

function withTempWorkspace(fn: (dir: string) => void) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-i18n-messages-test-"));
  try {
    fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root: string, relPath: string, content: string) {
  const full = NodePath.join(root, relPath);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, "utf8");
}

describe("sourceFileMessages", () => {
  it("reads a message passed to a parameter typed as t", () => {
    const source = [
      'import { t } from "./i18n.ts";',
      "export function label(id: string, resolve: typeof t = t) {",
      '  return resolve("Terminal {number}", { number: id });',
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["Terminal {number}"]);
  });

  it("reads a message passed to a member typed as t and ignores unrelated Promise.resolve", () => {
    const source = [
      "interface Context { readonly resolve: typeof t }",
      "function chip(context: Context, label: string) {",
      '  void Promise.resolve("done");',
      '  return context.resolve("Browser element, {label}", { label });',
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["Browser element, {label}"]);
  });

  it("reads a message passed to a parameter typed through an alias of t", () => {
    const source = [
      "type GT = typeof t;",
      'const title = (gt: GT) => gt("Remote environments");',
    ].join("\n");

    expect(keysOf(source)).toEqual(["Remote environments"]);
  });

  it("keys a parameter typed as tn on its other form", () => {
    const source =
      'const count = (n: number, plural: typeof tn) => plural(n, "{count} region", "{count} regions");';

    expect(sourceFileMessages("View.tsx", source)).toEqual([
      { key: "{count} regions", plural: true, one: "{count} region" },
    ]);
  });

  it("reads a message passed to a destructured parameter typed as tn", () => {
    const source =
      'const count = ({ plural }: { plural: typeof tn }, n: number) => plural(n, "{count} region", "{count} regions");';

    expect(sourceFileMessages("View.tsx", source)).toEqual([
      { key: "{count} regions", plural: true, one: "{count} region" },
    ]);
  });

  it("reads a message passed to a class getter or constructor parameter property while ignoring Promise.resolve", () => {
    const source = [
      "class Controller {",
      "  constructor(private readonly resolveProp: typeof t, public pluralProp?: typeof tn) {}",
      "  private get resolve(): typeof t { return t; }",
      '  run(count: number) { void Promise.resolve("done"); return [this.resolve("Recording"), this.resolveProp("Saving"), this.pluralProp?.(count, "{count} clip", "{count} clips")]; }',
      "}",
    ].join("\n");

    expect(sourceFileMessages("View.tsx", source)).toEqual([
      { key: "Recording", plural: false },
      { key: "Saving", plural: false },
      { key: "{count} clips", plural: true, one: "{count} clip" },
    ]);
  });

  it("reads a message passed to a standalone constructor parameter default without another translator marker", () => {
    const source = [
      "export class Recorder {",
      "  constructor(private readonly resolve = t) {}",
      '  run() { return this.resolve("Saving"); }',
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["Saving"]);
  });

  it("evaluates parameter and destructured defaults in progressive parameter scope", () => {
    const source = [
      'export function label(resolve: typeof t = t, title = resolve("Untitled")) { return title; }',
      'export function chip({ resolve = t, title = resolve("Chip title") }: { resolve?: typeof t; title?: string }) { return title; }',
      "export function outer(resolve: typeof t) {",
      '  const inner = (resolve: (value: string) => void, ignored = resolve("done")) => ignored;',
      '  const nested = ({ resolve, ignored = resolve("also-done") }: { resolve: (value: string) => void; ignored?: void }) => ignored;',
      "  return [inner, nested];",
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["Untitled", "Chip title"]);
  });

  it("reads a message passed to a contextually-typed callback parameter while ignoring Promise.resolve", () => {
    const source = [
      "interface RenderContext { resolve: typeof t }",
      "declare function createRegistry<T>(opts: { render: (record: string, context: T) => string }): unknown;",
      "const registry = createRegistry<RenderContext>({",
      '  render: (record, context) => { void Promise.resolve("done"); return context.resolve("Browser element, {label}", { label: record }); },',
      "});",
    ].join("\n");

    expect(keysOf(source)).toEqual(["Browser element, {label}"]);
  });

  it("extracts messages from contextually-typed destructured callbacks and defaults", () => {
    const source = [
      "interface Context { readonly resolve: typeof t; }",
      'export const label: (ctx: Context) => string = ({ resolve }) => resolve("Yes");',
      'export function Row({ note = t("Default note") }: { note?: string }) { return note; }',
    ].join("\n");

    expect(keysOf(source)).toEqual(["Yes", "Default note"]);
  });

  it("ignores untyped shadowing callbacks and unrelated map receivers even when a translator member shares the name", () => {
    const source = [
      "interface Unrelated { readonly resolve: typeof t; }",
      "export function wait(resolve: typeof t) {",
      '  const outer = resolve("Outer");',
      '  void new Promise<string>((resolve) => resolve("done"));',
      '  void [Promise].map((p) => p.resolve("also-done"));',
      "  return outer;",
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["Outer"]);
  });

  it("reads a message passed to an optional union translator parameter", () => {
    const source = [
      "function diffRangeLabel(start: string, resolve: typeof t | undefined) {",
      '  return resolve ? resolve("L{start} (before)", { start }) : start;',
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["L{start} (before)"]);
  });

  it("ignores a call to a parameter that a typed inner parameter shadows", () => {
    const source = [
      "function wait(resolve: typeof t) {",
      '  return new Promise<string>((resolve: (value: string) => void) => resolve("done"));',
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual([]);
  });

  it("ignores a call to a function that is not a translator", () => {
    const source = 'new Promise((resolve) => resolve("done")); t("Saved");';

    expect(keysOf(source)).toEqual(["Saved"]);
  });

  it("extracts messages through standard collection helpers and constrained generic translators", () => {
    const source = [
      "interface Context { readonly resolve: typeof t; }",
      "export function collect<F extends typeof t>(record: Record<string, Context>, set: Set<Context>, genericT: F) {",
      '  const fromValues = Object.values(record).reduce((acc, ctx) => acc + ctx.resolve("From values"), "");',
      '  for (const ctx of set) ctx.resolve("From set");',
      '  return fromValues + genericT("From generic");',
      "}",
    ].join("\n");

    expect(keysOf(source)).toEqual(["From values", "From set", "From generic"]);
  });

  it("extracts messages through external React and Effect declarations", () => {
    const source = [
      'import type { FC } from "react";',
      'import { useCallback, useMemo } from "react";',
      'import * as Option from "effect/Option";',
      "interface Props { readonly resolve: typeof t; }",
      "export const Panel: FC<Props> = ({ resolve }) => {",
      '  const memoized = useMemo(() => resolve("From useMemo"), [resolve]);',
      '  const handler = useCallback(() => resolve("From useCallback"), [resolve]);',
      '  const mapped = Option.map(Option.some({ resolve }), (ctx) => ctx.resolve("From Option.map"));',
      '  return resolve("From FC") + memoized + handler() + String(mapped);',
      "};",
    ].join("\n");

    expect(keysOf(source)).toEqual([
      "From useMemo",
      "From useCallback",
      "From Option.map",
      "From FC",
    ]);
  });

  it("reads direct and parameter calls imported from workspace packages including relative re-exports", () => {
    const source = [
      'import { t, tn } from "@t3tools/shared/i18n";',
      'import type { VoiceInputControllerDependencies } from "@t3tools/client-runtime/voice-input";',
      'export const direct = t("Direct workspace message");',
      "export function label(n: number, resolve: typeof t = t, plural: typeof tn = tn) {",
      '  return `${resolve("Parameter workspace message")}: ${plural(n, "{count} tab", "{count} tabs")}`;',
      "}",
      "export function voiceFail(deps: VoiceInputControllerDependencies) {",
      '  return deps.resolve?.("Voice microphone failed.");',
      "}",
    ].join("\n");

    expect(sourceFileMessages("View.tsx", source)).toEqual([
      { key: "Direct workspace message", plural: false },
      { key: "Parameter workspace message", plural: false },
      { key: "{count} tabs", plural: true, one: "{count} tab" },
      { key: "Voice microphone failed.", plural: false },
    ]);
  });

  it("ignores local non-translator declarations in script files without imports or exports", () => {
    expect(keysOf('const t = (value: string) => value; t("Non translator");')).toEqual([]);
    expect(keysOf('function t(value: string) { return value; } t("Non translator");')).toEqual([]);
    expect(keysOf('var t = (value: string) => value; t("Non translator");')).toEqual([]);
  });
});

describe("collectSourceMessages", () => {
  it("throws when a configured source directory is missing", () => {
    withTempWorkspace((dir) => {
      const missing = NodePath.join(dir, "missing-i18n-dir");
      expect(() => collectSourceMessages(dir, [missing])).toThrow(/ENOENT/);
    });
  });

  it.skipIf(isWindowsHost)(
    "throws when a discovered source file is unreadable instead of silently dropping its messages",
    () => {
      withTempWorkspace((dir) => {
        writeFile(
          dir,
          "packages/shared/src/terminalLabels.ts",
          'export const label = (resolve: typeof t = t) => resolve("Terminal {number}", { number: 2 });\n',
        );
        const target = NodePath.join(dir, "packages/shared/src/terminalLabels.ts");
        NodeFS.chmodSync(target, 0o000);
        try {
          expect(() => collectSourceMessages(dir, ["packages/shared/src"])).toThrow(
            /EACCES|Could not load/,
          );
        } finally {
          NodeFS.chmodSync(target, 0o644);
        }
      });
    },
  );

  it("keeps extracting messages when a translator interface moves to an imported module", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/Context.ts",
        [
          'import type { t } from "@t3tools/shared/i18n";',
          "export interface Context { readonly resolve: typeof t; }",
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/View.ts",
        [
          'import type { Context } from "./Context";',
          "export function label(ctx: Context) {",
          '  void Promise.resolve("done");',
          '  return ctx.resolve("Terminal {number}", { number: 2 });',
          "}",
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...messages.keys()]).toEqual(["Terminal {number}"]);
      expect([...messages.get("Terminal {number}")!.files]).toEqual(["apps/web/src/View.ts"]);
    });
  });

  it("retains inherited translator members across files alongside local translator members", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/Base.ts",
        "export interface Base { readonly resolve: typeof t; }\n",
      );
      writeFile(
        dir,
        "apps/web/src/Context.ts",
        [
          'import type { Base } from "./Base";',
          "export interface Context extends Base { readonly plural: typeof tn; }",
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/Consumer.ts",
        [
          'import type { Context } from "./Context";',
          "export function render(ctx: Context, count: number) {",
          '  return `${ctx.resolve("Yes")}: ${ctx.plural(count, "{count} item", "{count} items")}`;',
          "}",
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...messages.keys()].toSorted()).toEqual(["Yes", "{count} items"]);
      expect(messages.get("{count} items")).toMatchObject({
        plural: true,
        one: "{count} item",
      });
    });
  });

  it("resolves default-exported interfaces with local and inherited translator members", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/Base.ts",
        "export default interface Base { readonly resolve: typeof t; }\n",
      );
      writeFile(
        dir,
        "apps/web/src/Context.ts",
        [
          'import type Base from "./Base";',
          "export default interface Context extends Base { readonly plural: typeof tn; }",
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/Consumer.ts",
        [
          'import type Context from "./Context";',
          "export function render(ctx: Context, count: number) {",
          '  return `${ctx.resolve("Confirm")}: ${ctx.plural(count, "{count} step", "{count} steps")}`;',
          "}",
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...messages.keys()].toSorted()).toEqual(["Confirm", "{count} steps"]);
    });
  });

  it("extracts messages from cross-module anonymous default functions and standalone constructor defaults", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/helper.ts",
        "export default function (cb: (resolve: typeof t) => string) { return cb(t); }\n",
      );
      writeFile(
        dir,
        "apps/web/src/Consumer.ts",
        [
          'import run from "./helper";',
          'export const text = run((resolve) => resolve("Untitled"));',
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/StandaloneRecorder.ts",
        [
          "export class StandaloneRecorder {",
          "  constructor(private readonly resolve = t) {}",
          '  save() { return this.resolve("Saving"); }',
          "}",
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...messages.keys()].toSorted()).toEqual(["Saving", "Untitled"]);
    });
  });

  it("resolves translator types imported through workspace package exports", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "packages/client-runtime/package.json",
        JSON.stringify({
          name: "@t3tools/client-runtime",
          exports: {
            "./voice-input": {
              types: "./src/voice-input/index.ts",
              default: "./src/voice-input/index.ts",
            },
          },
        }),
      );
      writeFile(
        dir,
        "packages/client-runtime/src/voice-input/controller.ts",
        "export type VoiceInputControllerDependencies = { readonly resolve?: typeof t; };\n",
      );
      writeFile(
        dir,
        "packages/client-runtime/src/voice-input/index.ts",
        'export * from "./controller.ts";\n',
      );
      writeFile(
        dir,
        "apps/web/src/speech/Consumer.ts",
        [
          'import type { VoiceInputControllerDependencies } from "@t3tools/client-runtime/voice-input";',
          "export function fail(deps: VoiceInputControllerDependencies) {",
          '  return deps.resolve?.("Could not start microphone.");',
          "}",
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src", "packages/client-runtime/src"]);
      expect([...messages.keys()]).toEqual(["Could not start microphone."]);
      // Scoped extraction still resolves workspace types without scanning the other package's messages.
      const scopedMessages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...scopedMessages.keys()]).toEqual(["Could not start microphone."]);
    });
  });

  it("resolves cross-file generic registry callbacks without leaking unrelated receivers", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "apps/web/src/registry.ts",
        [
          "export interface Handler<TCtx> { render: (item: string, context: TCtx) => string; }",
          "export function createRegistry<TCtx>(opts: { handlers: ReadonlyArray<Handler<TCtx>> }) { return opts; }",
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/Chips.tsx",
        [
          'import { createRegistry } from "./registry";',
          "interface RenderContext { readonly resolve: typeof t; }",
          "export const registry = createRegistry<RenderContext>({",
          "  handlers: [",
          '    { render: (item, ctx) => ctx.resolve("Chip {item}", { item }) },',
          "  ],",
          "});",
          'export const ignored = [Promise].map((p) => p.resolve("ignored"));',
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...messages.keys()]).toEqual(["Chip {item}"]);
    });
  });

  it("resolves external package declarations and ignores script-file shadowing in collectSourceMessages", () => {
    withTempWorkspace((dir) => {
      writeFile(
        dir,
        "node_modules/fake-react/package.json",
        JSON.stringify({ name: "fake-react", types: "./index.d.ts" }),
      );
      writeFile(
        dir,
        "node_modules/fake-react/index.d.ts",
        [
          "export type FC<P = {}> = (props: P) => string;",
          "export declare function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;",
          "export declare function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;",
        ].join("\n"),
      );
      writeFile(
        dir,
        "node_modules/fake-effect/package.json",
        JSON.stringify({ name: "fake-effect", types: "./index.d.ts" }),
      );
      writeFile(
        dir,
        "node_modules/fake-effect/index.d.ts",
        [
          "export interface Option<A> { readonly value: A; }",
          "export declare function some<A>(value: A): Option<A>;",
          "export declare function map<A, B>(self: Option<A>, f: (a: A) => B): Option<B>;",
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/Panel.tsx",
        [
          'import type { FC } from "fake-react";',
          'import { useCallback, useMemo } from "fake-react";',
          'import { map, some } from "fake-effect";',
          'import type { t } from "@t3tools/shared/i18n";',
          "interface Props { readonly resolve: typeof t; }",
          "export const Panel: FC<Props> = ({ resolve }) => {",
          '  const memoized = useMemo(() => resolve("Memoized label"), [resolve]);',
          '  const handler = useCallback(() => resolve("Callback label"), [resolve]);',
          '  const mapped = map(some({ resolve }), (ctx) => ctx.resolve("Option label"));',
          '  return resolve("Component label") + memoized + handler() + String(mapped);',
          "};",
        ].join("\n"),
      );
      writeFile(
        dir,
        "apps/web/src/ScriptShadow.ts",
        'const t = (value: string) => value; t("Shadowed script string");\n',
      );
      writeFile(
        dir,
        "node_modules/vendor/package.json",
        JSON.stringify({
          name: "vendor",
          exports: { "./i18n": { types: "./i18n.d.ts", default: "./i18n.d.ts" } },
        }),
      );
      writeFile(
        dir,
        "node_modules/vendor/i18n.d.ts",
        "export declare function t(message: string): number;\n",
      );
      writeFile(
        dir,
        "apps/web/src/ExternalI18n.ts",
        [
          'import { t } from "vendor/i18n";',
          'export const code = t("Vendor non-translator");',
        ].join("\n"),
      );

      const messages = collectSourceMessages(dir, ["apps/web/src"]);
      expect([...messages.keys()].toSorted()).toEqual([
        "Callback label",
        "Component label",
        "Memoized label",
        "Option label",
      ]);
    });
  });
});
