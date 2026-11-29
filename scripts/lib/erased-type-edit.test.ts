import { assert, describe, it } from "@effect/vitest";

import {
  isErasedTypeEditCandidate,
  isProvablyErasedTypeEdit,
  parseModifiedRegularFiles,
} from "./erased-type-edit.ts";

describe("erased-type-edit", () => {
  it("accepts only non-declaration TypeScript source extensions as candidates", () => {
    for (const file of ["a.ts", "a.tsx", "a.mts", "a.cts", "dir/File.TSX"]) {
      assert.isTrue(isErasedTypeEditCandidate(file), file);
    }
    for (const file of [
      "a.d.ts",
      "a.d.mts",
      "a.d.cts",
      "a.js",
      "a.jsx",
      "a.mjs",
      "a.cjs",
      "a.json",
      "README.md",
    ]) {
      assert.isFalse(isErasedTypeEditCandidate(file), file);
    }
  });

  it("extracts only modified regular files with unchanged mode and changed blob OID", () => {
    const fields = [
      ":100644 100644 1111111 2222222 M",
      "apps/server/src/a.ts",
      ":100755 100755 3333333 4444444 M",
      "scripts/tool.ts",
      // Added, deleted, mode-changed, symlink, gitlink, unchanged OID, typechange: all excluded.
      ":000000 100644 0000000 5555555 A",
      "apps/server/src/added.ts",
      ":100644 000000 5555555 0000000 D",
      "apps/server/src/deleted.ts",
      ":100644 100755 1111111 2222222 M",
      "apps/server/src/chmod.ts",
      ":100644 100644 1111111 1111111 M",
      "apps/server/src/same-oid.ts",
      ":120000 120000 1111111 2222222 M",
      "apps/server/src/link.ts",
      ":160000 160000 1111111 2222222 M",
      "apps/server/src/submodule",
      ":100644 120000 1111111 2222222 T",
      "apps/server/src/typechange.ts",
      "",
    ];
    assert.deepStrictEqual(parseModifiedRegularFiles(fields), [
      "apps/server/src/a.ts",
      "scripts/tool.ts",
    ]);
    // Also safely steps over 3-field rename/copy records and fails closed on malformed headers.
    assert.deepStrictEqual(
      parseModifiedRegularFiles([
        ":100644 100644 1111111 2222222 R100",
        "apps/server/src/old.ts",
        "apps/server/src/new.ts",
        ":100644 100644 3333333 4444444 M",
        "apps/server/src/kept.ts",
      ]),
      ["apps/server/src/kept.ts"],
    );
    assert.deepStrictEqual(parseModifiedRegularFiles(["not-a-header", "a.ts"]), []);
  });

  it.each([
    {
      name: "interface property widening",
      filePath: "apps/server/src/ThreadLaunchService.ts",
      before: [
        "export interface ThreadLaunchInitialMessage {",
        "  readonly demandId?: string;",
        "}",
        "export const run = (x: ThreadLaunchInitialMessage) => x.demandId ?? null;",
      ].join("\n"),
      after: [
        "export interface ThreadLaunchInitialMessage {",
        "  readonly demandId?: string | null;",
        "}",
        "export const run = (x: ThreadLaunchInitialMessage) => x.demandId ?? null;",
      ].join("\n"),
    },
    {
      name: "type alias and generic type parameter edit",
      filePath: "packages/shared/src/types.ts",
      before:
        "export type Demand<T extends string> = { readonly id: T };\nexport const ok = true;\n",
      after:
        "export type Demand<T extends string | null = null> = { readonly id: T };\nexport const ok = true;\n",
    },
    {
      name: "import type and export type edits",
      filePath: "apps/server/src/service.ts",
      before: [
        'import type { A } from "./a.ts";',
        'import { value, type B } from "./b.ts";',
        'export type { A } from "./a.ts";',
        "export const out = value;",
      ].join("\n"),
      after: [
        'import type { A, C } from "./a.ts";',
        'import { value, type B, type D } from "./b.ts";',
        'export type { A, C } from "./a.ts";',
        "export const out = value;",
      ].join("\n"),
    },
    {
      name: "multiline formatting wrap triggered by a widened parameter type",
      filePath: "apps/server/src/handler.ts",
      before: "export function handle(a: string, b: number): string { return `${a}:${b}`; }\n",
      after: [
        "export function handle(",
        "  a: string | null,",
        "  b: number,",
        "): string {",
        "  return `${a}:${b}`;",
        "}",
      ].join("\n"),
    },
    {
      name: "overload signature, type predicate, as, satisfies, non-null, and call generics",
      filePath: "apps/server/src/utils.ts",
      before: [
        "export function parse(input: unknown): unknown { return input; }",
        "export const pick = (x: unknown) => fn<string>((x as string) satisfies unknown);",
      ].join("\n"),
      after: [
        "export function parse(input: string): string;",
        "export function parse(input: unknown): unknown { return input; }",
        "export const pick = (x: unknown) => fn<string | null>((x! as string | null) satisfies unknown);",
      ].join("\n"),
    },
    {
      name: "class field and constructor parameter property type annotation widening",
      filePath: "apps/server/src/model.ts",
      before: "export class Model { field?: string; constructor(public id: string) {} }\n",
      after:
        "export class Model { field?: string | null; constructor(public id: string | null) {} }\n",
    },
    {
      name: "ambient declare module interface edit",
      filePath: "apps/web/src/augment.ts",
      before: 'declare module "./x" { interface Props { id: string; } }\nexport const n = 1;\n',
      after:
        'declare module "./x" { interface Props { id: string | null; } }\nexport const n = 1;\n',
    },
    {
      name: "TSX generic component type argument edit",
      filePath: "apps/web/src/View.tsx",
      before: "export const View = () => <List<string> items={[]}>hello  world</List>;\n",
      after: "export const View = () => <List<string | null> items={[]}>hello  world</List>;\n",
    },
    {
      name: "mts and cts type-only edits",
      filePath: "scripts/helper.cts",
      before: "export interface Opts { id: string }\nexport const x = 1;\n",
      after: "export interface Opts { id: string | null }\nexport const x = 1;\n",
    },
    {
      name: "JSDoc edit and pragma-like text inside unchanged string literal",
      filePath: "apps/server/src/doc.ts",
      before: [
        "/** Old doc */",
        "export interface Opts { id: string }",
        'export const pattern = "/* @jsxImportSource react */";',
      ].join("\n"),
      after: [
        "/** New doc with details */",
        "export interface Opts { id: string | null }",
        'export const pattern = "/* @jsxImportSource react */";',
      ].join("\n"),
    },
  ])("proves $name is erased at runtime", async ({ filePath, before, after }) => {
    assert.isTrue(await isProvablyErasedTypeEdit({ filePath, before, after }));
  });

  it.each([
    {
      name: "runtime expression change",
      filePath: "apps/server/src/a.ts",
      before: "export const x = 1 + 2;\n",
      after: "export const x = 1 - 2;\n",
    },
    {
      name: "default parameter value change",
      filePath: "apps/server/src/a.ts",
      before: "export function f(x: string = 'a') { return x; }\n",
      after: "export function f(x: string = 'b') { return x; }\n",
    },
    {
      name: "let to const binding change",
      filePath: "apps/server/src/a.ts",
      before: "export let x = 1;\n",
      after: "export const x = 1;\n",
    },
    {
      name: "side-effect or value import added",
      filePath: "apps/server/src/a.ts",
      before: "export const x = 1;\n",
      after: 'import "./side-effect.ts";\nexport const x = 1;\n',
    },
    {
      name: "value import converted to import type",
      filePath: "apps/server/src/a.ts",
      before: 'import { Foo } from "./foo.ts";\nexport const x = 1;\n',
      after: 'import type { Foo } from "./foo.ts";\nexport const x = 1;\n',
    },
    {
      name: "inline type-only import added without import type clause",
      filePath: "apps/server/src/a.ts",
      before: "export const x = 1;\n",
      after: 'import { type Foo } from "./foo.ts";\nexport const x = 1;\n',
    },
    {
      name: "import attributes changed",
      filePath: "apps/server/src/a.ts",
      before: 'import data from "./a.json" with { type: "json" };\nexport { data };\n',
      after: 'import data from "./a.json";\nexport { data };\n',
    },
    {
      name: "export star target changed",
      filePath: "apps/server/src/a.ts",
      before: 'export * from "./a.ts";\n',
      after: 'export * from "./b.ts";\n',
    },
    {
      name: "value re-export changed to inline type re-export",
      filePath: "apps/server/src/a.ts",
      before: 'export { Foo } from "./foo.ts";\n',
      after: 'export { type Foo } from "./foo.ts";\n',
    },
    {
      name: "enum member value changed",
      filePath: "apps/server/src/a.ts",
      before: "export enum Mode { A = 1 }\n",
      after: "export enum Mode { A = 2 }\n",
    },
    {
      name: "declare const enum fails open because importers can inline values",
      filePath: "apps/server/src/a.ts",
      before: "export declare const enum Mode { A = 1 }\n",
      after: "export declare const enum Mode { A = 2 }\n",
    },
    {
      name: "non-ambient namespace fails open",
      filePath: "apps/server/src/a.ts",
      before: "export namespace Ns { export interface A { x: string } }\n",
      after: "export namespace Ns { export interface A { x: string | null } }\n",
    },
    {
      name: "uninitialized class field added (observable under useDefineForClassFields)",
      filePath: "apps/server/src/a.ts",
      before: "export class A { x?: string; }\n",
      after: "export class A { x?: string; y?: number; }\n",
    },
    {
      name: "constructor parameter property modifier added",
      filePath: "apps/server/src/a.ts",
      before: "export class A { constructor(x: string) {} }\n",
      after: "export class A { constructor(public x: string) {} }\n",
    },
    {
      name: "class auto-accessor added",
      filePath: "apps/server/src/a.ts",
      before: 'export class A { x: string = "a"; }\n',
      after: 'export class A { accessor x: string = "a"; }\n',
    },
    {
      name: "decorated declaration fails open",
      filePath: "apps/server/src/a.ts",
      before: "export class A { @dec x?: string; }\n",
      after: "export class A { @dec x?: string | null; }\n",
    },
    {
      name: "import equals CJS syntax fails open",
      filePath: "apps/server/src/a.ts",
      before: 'import a = require("./a");\nexport { a };\n',
      after: 'import a = require("./b");\nexport { a };\n',
    },
    {
      name: "JSX text whitespace change is observable at runtime",
      filePath: "apps/web/src/View.tsx",
      before: "export const View = () => <div>hello world</div>;\n",
      after: "export const View = () => <div>hello  world</div>;\n",
    },
    {
      name: "tagged template raw escape change",
      filePath: "apps/server/src/a.ts",
      before: "export const s = tag`a\\nb`;\n",
      after: "export const s = tag`a\nb`;\n",
    },
    {
      name: "JSX pragma comment edit fails open",
      filePath: "apps/web/src/View.tsx",
      before: "/** @jsxImportSource react */\nexport const View = () => <div />;\n",
      after: "/** @jsxImportSource preact */\nexport const View = () => <div />;\n",
    },
    {
      name: "bundler PURE pragma comment edit fails open",
      filePath: "apps/server/src/a.ts",
      before: "export const x = /* #__PURE__ */ make();\n",
      after: "export const x = make();\n",
    },
    {
      name: "syntax error fails open",
      filePath: "apps/server/src/a.ts",
      before: "export const x = ;\n",
      after: "export const x = ;\n",
    },
    {
      name: "declaration .d.ts file fails open",
      filePath: "apps/server/src/types.d.ts",
      before: "export interface A { x: string }\n",
      after: "export interface A { x: string | null }\n",
    },
    {
      name: "binary NUL byte fails open",
      filePath: "apps/server/src/a.ts",
      before: new Uint8Array([0x65, 0x00, 0x78]),
      after: "export interface A { x: string }\n",
    },
    {
      name: "invalid UTF-8 bytes fail open",
      filePath: "apps/server/src/a.ts",
      before: new Uint8Array([0xff, 0xfe]),
      after: "export interface A { x: string }\n",
    },
    {
      name: "shebang interpreter change fails open",
      filePath: "scripts/cli.ts",
      before: "#!/usr/bin/env node\nexport const x = 1;\n",
      after: "#!/usr/bin/env bun\nexport const x = 1;\n",
    },
    {
      name: "shebang addition fails open",
      filePath: "scripts/cli.ts",
      before: "export const x = 1;\n",
      after: "#!/usr/bin/env node\nexport const x = 1;\n",
    },
    {
      name: "relocating PURE pragma comment fails open",
      filePath: "apps/server/src/a.ts",
      before: "export const a = /* @__PURE__ */ f();\nexport const b = g();\n",
      after: "export const a = f();\nexport const b = /* @__PURE__ */ g();\n",
    },
    {
      name: "relocating jsxImportSource pragma fails open",
      filePath: "apps/web/src/View.tsx",
      before: "/** @jsxImportSource preact */\nexport const V = () => <div />;\n",
      after: "export const V = () => <div />;\n/** @jsxImportSource preact */\n",
    },
    {
      name: "removing JSX comment splitting runtime text children fails open",
      filePath: "apps/web/src/View.tsx",
      before: "export const V = () => <div>a{/* c */}b</div>;\n",
      after: "export const V = () => <div>ab</div>;\n",
    },
    {
      name: "adding a UTF-8 BOM fails open",
      filePath: "apps/server/src/a.ts",
      before: "export interface A { x: string }\n",
      after: "\uFEFFexport interface A { x: string | null }\n",
    },
  ])("treats $name as runtime-changing / uncertain", async ({ filePath, before, after }) => {
    assert.isFalse(await isProvablyErasedTypeEdit({ filePath, before, after }));
  });
});
