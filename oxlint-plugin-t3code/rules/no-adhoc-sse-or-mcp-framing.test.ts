import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeModule from "node:module";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-adhoc-sse-or-mcp-framing");
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const oxlintPackageJsonPath = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json"),
).resolve("oxlint/package.json");

describe("t3code/no-adhoc-sse-or-mcp-framing", () => {
  rule.valid(
    "allows data: URI checks in UI code without SSE response splitting",
    `
      export function isInlineImage(url: string) {
        if (url.startsWith("blob:") || url.startsWith("data:")) return true;
        return /^data:image\\/png;base64,/.test(url);
      }
      export function splitLinesUnrelated(commitMessage: string) {
        return commitMessage.split("\\n");
      }
    `,
  );

  rule.valid(
    "allows canonical effect/encoding/Sse consumption with accept header",
    `
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      export function follow(response: { stream: Stream.Stream<Uint8Array> }) {
        const headers = { accept: "text/event-stream" };
        void headers;
        return response.stream.pipe(Stream.decodeText, Stream.pipeThroughChannel(Sse.decode()));
      }
    `,
  );

  rule.valid(
    "allows SSE server producers and stdio NDJSON Stream.splitLines with MCP accept headers",
    `
      import * as Stream from "effect/Stream";
      export const headers = { accept: "application/json, text/event-stream" };
      export const sendEvent = (json: string) => ({
        contentType: "text/event-stream",
        body: \`data: \${json}\\n\\n\`,
      });
      export const readStdio = (input: Stream.Stream<Uint8Array>) =>
        input.pipe(Stream.decodeText(), Stream.splitLines);
    `,
  );

  rule.invalid(
    "reports newline .split combined with startsWith('data:')",
    `
      export function parseSse(text: string) {
        return text
          .split(/\\r?\\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
      }
    `,
    (output) => {
      assert.match(output, /Do not hand-roll SSE or MCP response framing/);
    },
  );

  rule.invalid(
    "reports Stream.splitLines combined with startsWith('data: ')",
    `
      import * as Stream from "effect/Stream";
      export function decode(stream: Stream.Stream<Uint8Array>) {
        return stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.startsWith("data: ")),
        );
      }
    `,
  );

  rule.invalid(
    "reports content-type text/event-stream branching outside canonical SSE modules",
    `
      export function readBody(contentType: string, body: string) {
        if (contentType.includes("text/event-stream")) {
          return body;
        }
        return JSON.parse(body);
      }
    `,
  );

  rule.invalid(
    "reports manual colon field splitting in an event-stream reader",
    `
      import * as Stream from "effect/Stream";
      export const headers = { accept: "text/event-stream" };
      export function readFrame(stream: Stream.Stream<Uint8Array>) {
        return stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.map((line) => {
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            if (field === "id") return "id";
            if (field === "event" || field === "data") return "data";
            return "";
          }),
        );
      }
    `,
  );

  rule.invalid(
    "reports regex /^data:(.*)$/ extraction paired with newline splitting",
    `
      export function parseFrames(text: string) {
        return text
          .split(/\\r\\n|\\r|\\n/)
          .map((line) => /^data: ?(.*)$/.exec(line)?.[1])
          .filter(Boolean);
      }
    `,
  );

  rule.valid(
    "allows newline-separated data-URI lists without SSE payload extraction",
    `
      export function extractDataUrisByName(clipboardText: string) {
        return clipboardText
          .split("\\n")
          .map((url) => url.trim())
          .filter((url) => url.startsWith("data:"));
      }
      export function extractAllowedAttachmentUrls(text: string) {
        return text
          .split(/\\r?\\n/)
          .filter((entry) => entry.startsWith("https://") || entry.startsWith("data:"));
      }
      export function extractBase64DataUris(text: string) {
        return text
          .split("\\n")
          .filter((line) => line.startsWith("data:") && line.includes(";base64,"));
      }
    `,
  );

  rule.valid(
    "respects lexical shadowing when an inner const shadows an outer newline constant",
    `
      const SEP = "\\n";
      export function parseCsv(text: string) {
        const SEP = ",";
        return text.split(SEP).filter((line) => line.startsWith("data:"));
      }
      export function useOuter(text: string) {
        return text.split(SEP);
      }
    `,
  );

  rule.invalid(
    "reports constant newline separator even when an unrelated scope declares the same const name",
    `
      export function splitCsv(text: string) {
        const SEP = ",";
        return text.split(SEP);
      }
      export function parseSse(text: string) {
        const SEP = "\\n";
        return text.split(SEP).filter((line) => line.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "resolves switch discriminant against outer scope rather than switch-body lexical declarations",
    `
      const SEP = "\\n";
      export function parseSwitch(text: string) {
        switch (text.split(SEP).filter((line) => line.startsWith("data:")).length) {
          case 0:
            const SEP = ",";
            return SEP;
          default:
            return "";
        }
      }
    `,
  );

  rule.valid(
    "respects lexical shadowing inside a class static block",
    `
      const SEP = "\\n";
      export class Parser {
        static {
          const SEP = ",";
          void "a,b".split(SEP).filter((line) => line.startsWith("data:"));
        }
      }
      export function useOuter(text: string) {
        return text.split(SEP);
      }
    `,
  );

  rule.invalid(
    "reports newline const declared inside a class static block shadowing an outer non-newline const",
    `
      const SEP = ",";
      export class Parser {
        static {
          const SEP = "\\n";
          void "a\\nb".split(SEP).filter((line) => line.startsWith("data:"));
        }
      }
    `,
  );

  rule.invalid(
    "follows const alias chains through Oxlint variable references",
    `
      const RAW_SEP = "\\n";
      const SEP = RAW_SEP;
      export function parseAliased(text: string) {
        return text.split(SEP).filter((line) => line.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "resolves const separator when merged with a TypeScript type alias of the same name",
    `
      const SEP = "\\n";
      type SEP = typeof SEP;
      export function parseMergedType(body: string, _marker?: SEP) {
        return body.split(SEP).filter((line) => line.startsWith("data: "));
      }
    `,
  );

  rule.invalid(
    "resolves const separator when merged with a TypeScript interface of the same name",
    `
      const SEP = "\\n";
      interface SEP {
        readonly kind: string;
      }
      export function parseMergedInterface(body: string, _marker?: SEP) {
        return body.split(SEP).filter((line) => line.startsWith("data: "));
      }
    `,
  );

  rule.invalid(
    "reports equivalent prefix checks using indexOf('data:') === 0",
    `
      export function parseIndexOf(body: string) {
        return body
          .split("\\n")
          .filter((line) => line.indexOf("data:") === 0)
          .map((line) => JSON.parse(line.slice(5)));
      }
    `,
  );

  rule.invalid(
    "reports equivalent prefix checks using slice(0, 5) !== 'data:'",
    `
      export function parseSlicePrefix(body: string) {
        const out: Array<unknown> = [];
        for (const line of body.split("\\n")) {
          if (line.slice(0, 5) !== "data:") continue;
          out.push(JSON.parse(line.slice(5)));
        }
        return out;
      }
    `,
  );

  rule.invalid(
    "reports computed prefix length slice(0, PREFIX.length) === PREFIX",
    `
      const PREFIX = "data:";
      export function parseComputedPrefixLength(body: string) {
        return body
          .split("\\n")
          .filter((line) => line.slice(0, PREFIX.length) === PREFIX)
          .map((line) => JSON.parse(line.slice(PREFIX.length)));
      }
    `,
  );

  rule.invalid(
    "resolves computed split method when merged with a TypeScript type alias",
    `
      const KEY = "split";
      type KEY = typeof KEY;
      export function parseComputedSplit(s: string, _tag?: KEY) {
        return s[KEY]("\\n").filter((x) => x.startsWith("data: "));
      }
    `,
  );

  rule.invalid(
    "resolves computed startsWith method when merged with a TypeScript type alias",
    `
      const KEY = "startsWith";
      type KEY = typeof KEY;
      export function parseComputedStartsWith(s: string, _tag?: KEY) {
        return s.split("\\n").filter((x) => x[KEY]("data: "));
      }
    `,
  );

  rule.invalid(
    "resolves computed indexOf method when merged with a TypeScript type alias",
    `
      const KEY = "indexOf";
      type KEY = typeof KEY;
      export function parseComputedIndexOf(s: string, _tag?: KEY) {
        return s.split("\\n").filter((x) => x[KEY]("data:") === 0);
      }
    `,
  );

  rule.invalid(
    "resolves computed slice method when merged with a TypeScript type alias",
    `
      const KEY = "slice";
      type KEY = typeof KEY;
      export function parseComputedSlice(s: string, _tag?: KEY) {
        return s.split("\\n").filter((x) => x[KEY](0, 5) === "data:");
      }
    `,
  );

  rule.invalid(
    "reports new RegExp with cooked newline characters equivalent to /\\r?\\n/",
    `
      export function parseRegExpNewline(body: string) {
        return body.split(new RegExp("\\r?\\n")).filter((line) => line.startsWith("data: "));
      }
    `,
  );

  rule.invalid(
    "reports RegExp() call without new using cooked newline characters",
    `
      export function parseRegExpCallNewline(body: string) {
        return body.split(RegExp("\\r?\\n")).filter((line) => line.startsWith("data: "));
      }
    `,
  );

  rule.invalid(
    "reports new RegExp('text/event-stream') outside canonical SSE modules",
    `
      export function isEventStream(contentType: string) {
        return new RegExp("text/event-stream", "i").test(contentType);
      }
    `,
  );

  rule.valid(
    "allows canonical Sse.decode helper alongside unrelated sibling checking url.indexOf('data:') === 0",
    `
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      export function decodeResponse(contentType: string, stream: Stream.Stream<Uint8Array>) {
        if (contentType.includes("text/event-stream")) {
          return stream.pipe(Stream.decodeText(), Stream.pipeThroughChannel(Sse.decode()));
        }
        return stream;
      }
      export function isDataUrl(url: string) {
        return url.indexOf("data:") === 0;
      }
    `,
  );

  rule.valid(
    "allows canonical Sse.decode helper alongside unrelated class static block checking url.indexOf('data:') === 0",
    `
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      export function decodeResponse(contentType: string, stream: Stream.Stream<Uint8Array>) {
        if (contentType.includes("text/event-stream")) {
          return stream.pipe(Stream.decodeText(), Stream.pipeThroughChannel(Sse.decode()));
        }
        return stream;
      }
      export class UrlChecks {
        static {
          const sample = "data:image/png;base64,AAAA";
          void (sample.indexOf("data:") === 0);
        }
      }
    `,
  );

  rule.valid(
    "isolates nested class static blocks and unrelated sibling functions from outer newline splitters",
    `
      export function outerWithStaticBlock(text: string) {
        const lines = text.split("\\n");
        class CsvHelper {
          static {
            const SEP = ",";
            void "a,b".split(SEP).filter((line) => line.startsWith("data:"));
          }
        }
        return { lines, CsvHelper };
      }

      export function outerWithSiblingHelpers() {
        function splitCommit(message: string) {
          return message.split("\\n");
        }
        function isDataPrefix(entry: string) {
          return entry.startsWith("data:");
        }
        return { splitCommit, isDataPrefix };
      }
    `,
  );

  rule.invalid(
    "reports module-level newline .split combined with startsWith('data:')",
    `
      declare const text: string;
      export const frames = text.split("\\n").filter((line) => line.startsWith("data:"));
    `,
  );

  rule.invalid(
    "reports constant newline separators combined with startsWith('data:')",
    `
      const LINE_SEP = "\\n";
      const REGEX_SEP = /\\r?\\n/;
      export function parseWithStringConst(text: string) {
        return text.split(LINE_SEP).filter((line) => line.startsWith("data:"));
      }
      export function parseWithRegexConst(text: string) {
        return text.split(REGEX_SEP).filter((line) => line.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "reports SSE payload extraction even when the loop variable looks like a URL name",
    `
      export function parseDisguisedSse(text: string) {
        return text
          .split("\\n")
          .filter((url) => url.startsWith("data:"))
          .map((url) => JSON.parse(url.slice(5)));
      }
    `,
  );

  rule.invalid(
    "reports embedded template strings containing a hand-rolled SSE splitter",
    `
      export const EXTENSION_SOURCE = \`
        // ${"x".repeat(120)}
        function parseSseOrJson(body: string, contentType: string) {
          if (contentType.includes("text/event-stream")) {
            for (const line of body.split("\\\\n")) {
              if (line.startsWith("data:")) return JSON.parse(line.slice(5));
            }
          }
          return JSON.parse(body);
        }
      \`;
    `,
  );

  it.layer(NodeServices.layer)(
    "allows configured allowlisted files under oxlint overrides on the current platform",
    (it) => {
      it.effect("passes on allowlisted paths and still reports non-allowlisted paths", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const repoRoot = path.join(import.meta.dirname, "..", "..");
            const oxlintBin = path.join(path.dirname(oxlintPackageJsonPath), "bin", "oxlint");
            const pluginPath = path.join(repoRoot, "oxlint-plugin-t3code", "index.ts");
            const tempDir = yield* fs.realPath(
              yield* fs.makeTempDirectoryScoped({
                prefix: "t3code-sse-allowlist-",
              }),
            );
            const configPath = path.join(tempDir, ".oxlintrc.json");
            yield* fs.writeFileString(
              configPath,
              yield* encodeJson({
                jsPlugins: [{ name: "t3code", specifier: pluginPath }],
                rules: { "t3code/no-adhoc-sse-or-mcp-framing": "error" },
                overrides: [
                  {
                    files: [
                      "packages/shared/src/mcpResponsePayloads.ts",
                      "packages/source-control-tanstack-source/src/server/tanStackSourceEvents.ts",
                      "packages/provider-pi/src/server/mcpExtensionSource.ts",
                      "oxlint-plugin-t3code/rules/no-adhoc-sse-or-mcp-framing{,.test}.ts",
                    ],
                    rules: { "t3code/no-adhoc-sse-or-mcp-framing": "off" },
                  },
                ],
              }),
            );
            const violatingSource =
              'export const parse = (body: string) => body.split("\\n").filter((line) => line.startsWith("data:"));\n';
            const allowlisted = [
              path.join("packages", "shared", "src", "mcpResponsePayloads.ts"),
              path.join(
                "packages",
                "source-control-tanstack-source",
                "src",
                "server",
                "tanStackSourceEvents.ts",
              ),
              path.join("packages", "provider-pi", "src", "server", "mcpExtensionSource.ts"),
              path.join("oxlint-plugin-t3code", "rules", "no-adhoc-sse-or-mcp-framing.ts"),
              path.join("oxlint-plugin-t3code", "rules", "no-adhoc-sse-or-mcp-framing.test.ts"),
            ];
            const disallowed = path.join("packages", "shared", "src", "unauthorizedSse.ts");
            for (const relative of [...allowlisted, disallowed]) {
              const target = path.join(tempDir, relative);
              yield* fs.makeDirectory(path.dirname(target), { recursive: true });
              yield* fs.writeFileString(target, violatingSource);
            }
            const collect = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
              stream.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (acc, chunk) => acc + chunk,
                ),
              );
            const runOxlint = (files: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                const child = yield* spawner.spawn(
                  ChildProcess.make(
                    process.execPath,
                    [oxlintBin, "--config", configPath, ...files],
                    { cwd: tempDir },
                  ),
                );
                const [stdout, stderr, exitCode] = yield* Effect.all(
                  [
                    collect(child.stdout),
                    collect(child.stderr),
                    child.exitCode.pipe(Effect.map(Number)),
                  ],
                  { concurrency: "unbounded" },
                );
                return { stdout, stderr, exitCode };
              });

            const allowedResult = yield* runOxlint(allowlisted);
            assert.strictEqual(
              allowedResult.exitCode,
              0,
              `Allowlist check failed:\n${allowedResult.stdout}\n${allowedResult.stderr}`,
            );

            const disallowedResult = yield* runOxlint([disallowed]);
            assert.notStrictEqual(disallowedResult.exitCode, 0);
            assert.match(
              `${disallowedResult.stdout}\n${disallowedResult.stderr}`,
              /t3code\(no-adhoc-sse-or-mcp-framing\)/,
            );
          }),
        ),
      );
    },
  );
});
