import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { NO_ADHOC_SSE_OR_MCP_FRAMING_ALLOWLIST } from "../allowlists.ts";
import { createOxlintRuleHarness } from "../test/utils.ts";
import { countReferenceScans } from "../utils.ts";
import sseRule, { countCandidateComparisons } from "./no-adhoc-sse-or-mcp-framing.ts";
import wallClockDurationRule from "./no-wall-clock-duration.ts";

const rule = createOxlintRuleHarness("t3code/no-adhoc-sse-or-mcp-framing");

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
    "reports streaming buffer.indexOf('\\n\\n') SSE framing loop",
    `
      export function* parseStreamFrames(buffer: string) {
        let at: number;
        while ((at = buffer.indexOf("\\n\\n")) !== -1) {
          const frame = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          if (frame.startsWith("data: ")) yield JSON.parse(frame.slice(6));
        }
      }
    `,
  );

  rule.invalid(
    "reports streaming buffer.indexOf('\\n') SSE framing loop",
    `
      export function* parseStreamLines(buffer: string) {
        let at: number;
        while ((at = buffer.indexOf("\\n")) !== -1) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          if (line.startsWith("data: ")) yield JSON.parse(line.slice(6));
        }
      }
    `,
  );

  rule.invalid(
    "reports multiline /^data: ?(.+)$/m regex exec without an explicit splitter",
    `
      export function extractFirstEvent(body: string) {
        return /^data: ?(.+)$/m.exec(body)?.[1];
      }
    `,
  );

  rule.invalid(
    "reports multiline matchAll(/^data: ?(.*)$/gm) extraction",
    `
      export function extractAllEvents(body: string) {
        return Array.from(body.matchAll(/^data: ?(.*)$/gm), (match) => match[1]);
      }
    `,
  );

  rule.invalid(
    "reports new RegExp('^data: ?(.+)$', 'm') multiline extraction",
    `
      export function extractConstructedMultiline(body: string) {
        return new RegExp("^data: ?(.+)$", "m").exec(body)?.[1];
      }
    `,
  );

  rule.invalid(
    "reports parser split into a referenced sibling helper function",
    `
      function parseLine(line: string) {
        if (line.startsWith("data:")) return JSON.parse(line.slice(5));
        return undefined;
      }
      export function parseSse(body: string) {
        return body.split("\\n").map(parseLine).filter(Boolean);
      }
    `,
  );

  rule.invalid(
    "reports parser split across class methods connected via this.handle()",
    `
      export class SseReader {
        readonly out: Array<unknown> = [];
        push(chunk: string) {
          for (const line of chunk.split("\\n")) {
            this.handle(line);
          }
        }
        handle(line: string) {
          if (line.startsWith("data:")) {
            this.out.push(JSON.parse(line.slice(5)));
          }
        }
      }
    `,
  );

  rule.invalid(
    "reports factory helper returned callback connected to Stream.splitLines (TanStack Source shape)",
    `
      import * as Stream from "effect/Stream";
      export function frameReader(cursor: { lastEventId: string | undefined }) {
        let reports = false;
        return (line: string): boolean => {
          if (line === "") {
            const ended = reports;
            reports = false;
            return ended;
          }
          if (line.startsWith(":")) return false;
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1);
          if (field === "id") cursor.lastEventId = value;
          else if (field === "event" || field === "data") reports = true;
          return false;
        };
      }
      export function follow(stream: Stream.Stream<Uint8Array>, cursor: { lastEventId: string | undefined }) {
        const headers = { accept: "text/event-stream" };
        void headers;
        const readLine = frameReader(cursor);
        return stream.pipe(Stream.decodeText, Stream.splitLines, Stream.filter(readLine));
      }
    `,
  );

  rule.invalid(
    "reports content-type text/event-stream branching paired with response body parsing",
    `
      export async function readBody(contentType: string, response: Response) {
        if (contentType.includes("text/event-stream")) {
          return await response.text();
        }
        return await response.json();
      }
    `,
  );

  rule.invalid(
    "reports content-type regex containing parameter semicolon delimiter",
    `
      export async function readBody(contentType: string, response: Response) {
        if (/^text\\/event-stream\\s*(?:;|$)/i.test(contentType)) {
          return await response.text();
        }
        return await response.json();
      }
    `,
  );

  rule.invalid(
    "reports SSE data regex containing quantifier comma {0,1}",
    `
      export function parseQuantifier(text: string) {
        return text
          .split(/\\r?\\n/)
          .map((line) => /^data:\\s{0,1}(.*)$/.exec(line)?.[1])
          .filter(Boolean);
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
    "reports switch-statement and .split(': ') field parsing in an event-stream reader",
    `
      import * as Stream from "effect/Stream";
      export const headers = { accept: "text/event-stream" };
      export function readFrame(stream: Stream.Stream<Uint8Array>) {
        return stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.map((line) => {
            const [field, value] = line.split(": ");
            switch (field) {
              case "event":
                return value;
              case "data":
                return value;
              default:
                return "";
            }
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
    "isolates unrelated Effect.fn and Effect.fnUntraced functions from each other",
    `
      import * as Effect from "effect/Effect";
      export const splitCommit = Effect.fn("Git.splitCommit")(function* (message: string) {
        return message.split("\\n");
      });
      export const isDataValue = Effect.fn("Ui.isDataValue")(function* (value: string) {
        return value.startsWith("data:");
      });
      export const isDataUrl = Effect.fnUntraced(function* (url: string) {
        return url.startsWith("data:");
      });
      export const parsePayload = Effect.fn("Json.parse")(function* (raw: string) {
        return JSON.parse(raw);
      });
    `,
  );

  rule.valid(
    "isolates separate test cases in it() / it.effect() blocks from each other",
    `
      import * as Effect from "effect/Effect";
      import { describe, it } from "@effect/vitest";
      describe("unrelated tests", () => {
        it("splits commit lines", () => {
          return "a\\nb".split("\\n");
        });
        it("parses JSON", () => {
          return JSON.parse("{}");
        });
        it.effect("checks data prefix", () =>
          Effect.sync(() => {
            const value = "data:image/png";
            return value.startsWith("data:");
          }),
        );
      });
    `,
  );

  rule.valid(
    "allows canonical Sse.decode() alongside a separate Effect.fn that splits stderr lines",
    `
      import * as Effect from "effect/Effect";
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      export const readSse = Effect.fn("Client.readSse")(function* (
        contentType: string,
        stream: Stream.Stream<Uint8Array>,
      ) {
        if (contentType.includes("text/event-stream")) {
          return stream.pipe(Stream.decodeText(), Stream.pipeThroughChannel(Sse.decode()));
        }
        return stream;
      });
      export const readStderr = Effect.fn("Process.readStderr")(function* (stderr: string) {
        return stderr.split("\\n");
      });
    `,
  );

  rule.valid(
    "allows request Accept header negotiation and pass-through proxy header checks without body parsing",
    `
      export function negotiate(request: { headers: { accept?: string } }, rawBody: string) {
        const wantsSse = request.headers.accept?.includes("text/event-stream") ?? false;
        return { wantsSse, parsed: JSON.parse(rawBody) };
      }
      export function negotiateHeadersGet(headers: Headers) {
        return headers.get("accept")?.includes("text/event-stream") ?? false;
      }
      export function proxyHeaders(contentType: string, out: Headers) {
        if (contentType.includes("text/event-stream")) {
          out.set("cache-control", "no-transform");
        }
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
    "reports new RegExp wrapping a const RegExp literal",
    `
      const NEWLINE = /\\r?\\n/;
      export function parseWrappedConstRegex(body: string) {
        return body.split(new RegExp(NEWLINE, "g")).filter((line) => line.startsWith("data: "));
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
    "reports new RegExp('text/event-stream') helper called from a body parser outside canonical SSE modules",
    `
      function isEventStream(contentType: string) {
        return new RegExp("text/event-stream", "i").test(contentType);
      }
      export async function readBody(contentType: string, response: Response) {
        if (isEventStream(contentType)) return await response.text();
        return await response.json();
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

  rule.valid(
    "allows RFC 2397 data-URI redaction regexes called from line-splitting helpers",
    `
      const withoutDataPayload = (url: string): string => {
        const value = url.trim();
        const parsed = /^data:([^,;]*)/i.exec(value);
        if (!parsed) return url;
        return \`data:\${parsed[1] ?? ""},…\`;
      };
      export const withoutTreeDataPayloads = (tree: string) =>
        tree
          .split("\\n")
          .map((line) => withoutDataPayload(line))
          .join("\\n");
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
    "reports string-const newline separator combined with startsWith('data:')",
    `
      const LINE_SEP = "\\n";
      export function parseWithStringConst(text: string) {
        return text.split(LINE_SEP).filter((line) => line.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "reports regex-const newline separator combined with startsWith('data:')",
    `
      const REGEX_SEP = /\\r?\\n/;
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
    "reports streaming readers locating boundaries with buffer.search(/\\r?\\n\\r?\\n/)",
    `
      export function* parseSearch(buffer: string) {
        let at: number;
        while ((at = buffer.search(/\\r?\\n\\r?\\n/)) !== -1) {
          const frame = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          if (frame.startsWith("data: ")) yield JSON.parse(frame.slice(6));
        }
      }
    `,
  );

  rule.invalid(
    "reports newline boundary loops using regex exec, match, and string lastIndexOf",
    `
      export function parseExec(buffer: string) {
        const out: Array<unknown> = [];
        const re = /\\r?\\n/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(buffer)) !== null) {
          const line = buffer.slice(0, match.index);
          if (line.startsWith("data: ")) out.push(JSON.parse(line.slice(6)));
        }
        return out;
      }
    `,
  );

  rule.invalid(
    "reports newline scanning via string.match(/[^\\r\\n]+/g)",
    `
      export function parseMatchLines(buffer: string) {
        const lines = buffer.match(/[^\\r\\n]+/g) ?? [];
        return lines.filter((line) => line.startsWith("data: "));
      }
    `,
  );

  rule.invalid(
    "reports newline scanning via string.lastIndexOf('\\n')",
    `
      export function parseLastIndexOf(buffer: string) {
        const at = buffer.lastIndexOf("\\n");
        const tail = at === -1 ? buffer : buffer.slice(at + 1);
        return tail.startsWith("data: ") ? JSON.parse(tail.slice(6)) : null;
      }
    `,
  );

  rule.invalid(
    "reports multiline regexes matching data: after an embedded newline",
    `
      export function parseEventAndData(body: string) {
        return Array.from(body.matchAll(/^event: (.*)\\ndata: (.*)$/gm), (m) => ({
          event: m[1],
          data: m[2],
        }));
      }
    `,
  );

  rule.invalid(
    "reports newline-alternation data: regexes even without the m flag",
    `
      export function parseAfterNewlineRegex(body: string) {
        return body.match(/(?:^|\\r?\\n)data: ?([^\\r\\n]+)/g);
      }
    `,
  );

  rule.invalid(
    "reports streaming class using a #private method called via this.#handle(line)",
    `
      export class PrivateMethodSseReader {
        #buffer = "";
        push(chunk: string) {
          this.#buffer += chunk;
          let idx: number;
          while ((idx = this.#buffer.indexOf("\\n")) !== -1) {
            const line = this.#buffer.slice(0, idx);
            this.#buffer = this.#buffer.slice(idx + 1);
            this.#handle(line);
          }
        }
        #handle(line: string) {
          if (line.startsWith("data: ")) return JSON.parse(line.slice(6));
          return null;
        }
      }
    `,
  );

  rule.invalid(
    "reports streaming class using a #private arrow field called via this.#handle(line)",
    `
      export class PrivateFieldSseReader {
        #buffer = "";
        push(chunk: string) {
          this.#buffer += chunk;
          for (const line of this.#buffer.split("\\n")) {
            this.#handle(line);
          }
        }
        #handle = (line: string) => {
          if (line.startsWith("data: ")) return JSON.parse(line.slice(6));
          return null;
        };
      }
    `,
  );

  rule.invalid(
    "reports static class methods splitting and handling SSE frames",
    `
      export class StaticSseReader {
        static parse(body: string) {
          return body.split("\\n").map((line) => StaticSseReader.handle(line));
        }
        static handle(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        }
      }
    `,
  );

  rule.invalid(
    "reports object-literal methods splitting and handling SSE frames",
    `
      export const objectParser = {
        push(body: string) {
          return body.split("\\n").map((line) => this.handle(line));
        },
        handle(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        },
      };
    `,
  );

  rule.invalid(
    "reports object-literal helper method passed by property reference",
    `
      const helpers = {
        handle(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        },
      };
      export function decodeViaObjectHelper(body: string) {
        return body.split("\\n").map(helpers.handle);
      }
    `,
  );

  rule.invalid(
    "reports two separate helper functions linked through a shared caller",
    `
      function splitLines(body: string) {
        return body.split("\\n");
      }
      function parseLine(line: string) {
        return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
      }
      export function decodeViaSharedCaller(body: string) {
        return splitLines(body).map(parseLine);
      }
    `,
  );

  rule.invalid(
    "reports colon and SSE field-name helpers linked across separate functions",
    `
      export const ACCEPT_HEADER = { accept: "text/event-stream" };
      function splitColon(line: string) {
        const idx = line.indexOf(":");
        return idx < 0 ? [line, ""] : [line.slice(0, idx), line.slice(idx + 1)];
      }
      function applyField(field: string, value: string) {
        if (field === "event") return value;
        if (field === "data") return value;
        return null;
      }
      export function readEventStream(body: string) {
        return body.split("\\n").map((line) => {
          const [field, value] = splitColon(line);
          return applyField(field!, value!);
        });
      }
    `,
  );

  rule.invalid(
    "reports Stream combinators not on a hardcoded allowlist (mapAccumEffect + filterEffect)",
    `
      import * as Effect from "effect/Effect";
      import * as Stream from "effect/Stream";
      export function parsePipeline(chunks: Stream.Stream<string>) {
        return chunks.pipe(
          Stream.mapAccumEffect("", (acc, chunk) =>
            Effect.succeed(["", (acc + chunk).split("\\n")] as const),
          ),
          Stream.flatMap((lines) => Stream.fromIterable(lines)),
          Stream.filterEffect((line) => Effect.succeed(line.startsWith("data: "))),
        );
      }
    `,
  );

  rule.invalid(
    "reports acceptedResponse.headers.get('content-type') checks that read the body",
    `
      export async function readAcceptedResponse(acceptedResponse: Response) {
        if (acceptedResponse.headers.get("content-type")?.includes("text/event-stream")) {
          return await acceptedResponse.text();
        }
        return "";
      }
    `,
  );

  rule.invalid(
    "reports content-type event-stream branch that iterates response.body with for-await",
    `
      export async function consumeChunks(response: Response) {
        if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            void chunk;
          }
        }
      }
    `,
  );

  rule.valid(
    "allows real repo data-URI regexes (grouped MIME, lookahead, bare ^data:) called from line-splitting helpers",
    `
      function mediaMimeType(source: string) {
        return /^data:((?:image|video|audio)\\/[\\w.+-]+)[;,]/i.exec(source)?.[1] ?? null;
      }
      function parseInlineFavicon(url: string) {
        return /^data:(image\\/[a-z0-9.+-]+)((?:;[^,]*)?),(.*)$/is.exec(url);
      }
      function isBlockedDataUri(uri: string) {
        return /^data:(?!image\\/|video\\/)/i.test(uri);
      }
      function bareDataUrlCheck(url: string) {
        return /^data:/i.test(url);
      }
      export function classifyLines(text: string) {
        return text.split("\\n").map((line) => ({
          mime: mediaMimeType(line),
          fav: parseInlineFavicon(line),
          blocked: isBlockedDataUri(line),
          bare: bareDataUrlCheck(line),
        }));
      }
    `,
  );

  rule.valid(
    "allows Accept-header checks through ??, ||, and arbitrary const names even alongside JSON.parse",
    `
      export function handleRequest(headers: Headers, rawBody: string) {
        const parsed = JSON.parse(rawBody);
        const wantsSse = (headers.get("accept") ?? "").includes("text/event-stream");
        const wanted = (headers.get("accept") || "").toLowerCase();
        if (wantsSse || wanted.includes("text/event-stream")) {
          return { sse: true, parsed };
        }
        return { sse: false, parsed };
      }
    `,
  );

  rule.valid(
    "allows pass-through proxy forwarding response.body without reading or parsing it",
    `
      export async function proxyResponse(req: Request) {
        const response = await fetch(req);
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          return new Response(response.body, {
            status: response.status,
            headers: { "x-no-compress": "1" },
          });
        }
        return response;
      }
    `,
  );

  rule.valid(
    "allows NDJSON line splitting followed by JSON.parse and data-URI checks on parsed fields",
    `
      function isDataUrl(url: string) {
        return url.startsWith("data:");
      }
      function checkField(value: string) {
        return value.startsWith("data:");
      }
      export function loadNdjson(raw: string) {
        const kept: Array<unknown> = [];
        for (const line of raw.split("\\n")) {
          const record = JSON.parse(line) as { avatarUrl: string; value: string };
          if (isDataUrl(record.avatarUrl) || checkField(record.value) || record.value.startsWith("data:")) {
            continue;
          }
          kept.push(record);
        }
        return kept;
      }
      export function loadNdjsonChain(raw: string) {
        return raw
          .split("\\n")
          .map((line) => JSON.parse(line) as { value: string })
          .filter((record) => !checkField(record.value));
      }
    `,
  );

  rule.invalid(
    "reports cooked newline regex string passed to matchAll",
    `
      export function parseCookedNewlineString(body: string) {
        return Array.from(body.matchAll("(?:^|\\n)data: ?([^\\n]+)"), (m) => JSON.parse(m[1]!));
      }
    `,
  );

  rule.invalid(
    "reports escaped newline regex string passed to matchAll",
    `
      export function parseEscapedNewlineString(body: string) {
        return Array.from(body.matchAll("(?:^|\\\\n)data: ?([^\\\\n]+)"), (m) => JSON.parse(m[1]!));
      }
    `,
  );

  rule.invalid(
    "reports positive newline character class /(?:^|[\\r\\n])data: ?([^\\r\\n]+)/g",
    `
      export function parseCharClassNewline(body: string) {
        return Array.from(body.matchAll(/(?:^|[\\r\\n])data: ?([^\\r\\n]+)/g), (m) =>
          JSON.parse(m[1]!),
        );
      }
    `,
  );

  rule.invalid(
    "reports cooked string with positive newline character class passed to matchAll",
    `
      export function parseCookedCharClass(body: string) {
        return Array.from(body.matchAll("(?:^|[\\r\\n])data: ?([^\\r\\n]+)"), (m) =>
          JSON.parse(m[1]!),
        );
      }
    `,
  );

  rule.invalid(
    "reports nested grouped captures around data in positive newline character class regex",
    `
      export function parseNestedGroupData(body: string) {
        return Array.from(body.matchAll(/(?:^|[\\r\\n])(?<key>(data)): ?([^\\r\\n]+)/g), (m) =>
          JSON.parse(m[2]!),
        );
      }
    `,
  );

  rule.invalid(
    "reports body.split(/^data: ?/m) using an SSE data regex as the split separator",
    `
      export function parseSplitDataRegex(body: string) {
        return body
          .split(/^data: ?/m)
          .slice(1)
          .map((s) => JSON.parse(s));
      }
    `,
  );

  rule.invalid(
    "reports lastIndexOf('data:', 0) === 0 prefix check",
    `
      export function parseLastIndexOfPrefixEq(body: string) {
        return body
          .split("\\n")
          .filter((line) => line.lastIndexOf("data:", 0) === 0)
          .map((line) => JSON.parse(line.slice(5)));
      }
    `,
  );

  rule.invalid(
    "reports lastIndexOf('data:', 0) !== 0 negated prefix check",
    `
      export function parseLastIndexOfPrefixNeq(body: string) {
        const out: Array<unknown> = [];
        for (const line of body.split("\\n")) {
          if (line.lastIndexOf("data:", 0) !== 0) continue;
          out.push(JSON.parse(line.slice(5)));
        }
        return out;
      }
    `,
  );

  rule.invalid(
    "reports pipeline filtering inline after calling a helper splitter",
    `
      function split(raw: string) {
        return raw.split("\\n");
      }
      export function decode(raw: string) {
        return split(raw)
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)));
      }
    `,
  );

  rule.invalid(
    "reports helper splitter linked through an inline pipeline callback to a helper parser",
    `
      function splitLines(raw: string) {
        return raw.split("\\n");
      }
      function parseLine(line: string) {
        return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
      }
      export function decode(raw: string) {
        return splitLines(raw).map((line) => parseLine(line));
      }
    `,
  );

  rule.invalid(
    "reports inline URL-named filter linked to a helper payload extractor",
    `
      function payload(line: string) {
        return JSON.parse(line.slice(5));
      }
      export function decode(raw: string) {
        return raw
          .split("\\n")
          .filter((url) => url.startsWith("data:"))
          .map(payload);
      }
    `,
  );

  rule.invalid(
    "reports named FunctionExpression callbacks inside Array pipelines",
    `
      export function decodeNamedCb(raw: string) {
        return raw
          .split("\\n")
          .filter(function isDataLine(line) {
            return line.startsWith("data: ");
          })
          .map(function decodeJson(line) {
            return JSON.parse(line.slice(6));
          });
      }
    `,
  );

  rule.invalid(
    "reports named FunctionExpression callbacks inside Stream pipelines",
    `
      import * as Stream from "effect/Stream";
      export function parseStreamNamed(chunks: Stream.Stream<string>) {
        return chunks.pipe(
          Stream.mapConcat(function splitChunk(chunk) {
            return chunk.split("\\n");
          }),
          Stream.filter(function isSseLine(line) {
            return line.startsWith("data: ");
          }),
        );
      }
    `,
  );

  rule.invalid(
    "reports Stream pipeline combining a named helper splitter with an inline data filter",
    `
      import * as Stream from "effect/Stream";
      function splitChunk(chunk: string) {
        return chunk.split("\\n");
      }
      export function parseStreamHelper(chunks: Stream.Stream<string>) {
        return chunks.pipe(
          Stream.mapConcat(splitChunk),
          Stream.filter((line) => line.startsWith("data: ")),
        );
      }
    `,
  );

  rule.valid(
    "keeps named handlers passed to separate route, test, and Effect.fn registrations isolated",
    `
      import * as Effect from "effect/Effect";
      interface Router {
        get: (path: string, handler: (input: string) => unknown) => Router;
      }
      declare function it(name: string, fn: () => unknown): void;

      function commits(text: string) {
        return text.split("\\n");
      }
      function prefix(value: string) {
        return value.startsWith("data:");
      }

      export function routes(app: Router) {
        app.get("/commits", commits);
        app.get("/images", prefix);
      }
      export function boundRoutes(app: Router) {
        const boundCommits = commits.bind(null);
        const boundPrefix = prefix.bind(null);
        app.get("/commits-bound", boundCommits);
        app.get("/images-bound", boundPrefix);
      }
      export function registerTests() {
        it("commits", () => commits("a\\nb"));
        it("prefix", () => prefix("data:x"));
        it("direct-commits", commits as unknown as () => unknown);
        it("direct-prefix", prefix as unknown as () => unknown);
        Effect.fn("directA")(commits);
        Effect.fn("directB")(prefix);
      }
      export const opA = Effect.fn("opA")(function* (s: string) {
        return commits(s);
      });
      export const opB = Effect.fn("opB")(function* (s: string) {
        return prefix(s);
      });
    `,
  );

  rule.invalid(
    "reports #private bound class field referencing a #private SSE reader method",
    `
      export class BoundPrivateFieldReader {
        #read(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        }
        #bound = this.#read.bind(this);
        decode(body: string) {
          return body.split("\\n").map(this.#bound);
        }
      }
    `,
  );

  rule.invalid(
    "reports object literal containing only a bound helper property",
    `
      function read(line: string) {
        return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
      }
      const handlers = { read: read.bind(null) };
      export function decodeViaBoundObjectProp(raw: string) {
        return raw.split("\\n").map(handlers.read);
      }
    `,
  );

  rule.invalid(
    "reports direct new Reader().read(line) instance method invocation",
    `
      class Reader {
        read(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        }
      }
      export function decodeDirectNew(body: string) {
        return body.split("\\n").map((line) => new Reader().read(line));
      }
    `,
  );

  rule.valid(
    "allows pass-through proxy guarded by !== 'text/event-stream' or explicit === false",
    `
      export async function proxyNeq(type: string, response: Response) {
        if (type !== "text/event-stream") return await response.json();
        return response;
      }
      export async function proxyExplicitFalse(type: string, response: Response) {
        if (type.includes("text/event-stream") === false) return await response.json();
        return response;
      }
      export async function proxyNegatedAnd(type: string, forceSse: boolean, response: Response) {
        if (type !== "text/event-stream" && !forceSse) return await response.json();
        return response;
      }
      export async function proxyNegatedElseExit(type: string, response: Response, log: () => void) {
        if (type !== "text/event-stream") {
          log();
        } else {
          return response;
        }
        return await response.json();
      }
    `,
  );

  rule.invalid(
    "reports SSE body read after !== 'text/event-stream' early pass-through",
    `
      export async function readAfterNeq(type: string, response: Response) {
        if (type !== "text/event-stream") return response;
        return await response.text();
      }
    `,
  );

  rule.invalid(
    "reports SSE body read after compound type === 'text/event-stream' && allowPassThrough guard",
    `
      export async function readAfterCompoundAnd(
        type: string,
        allowPassThrough: boolean,
        response: Response,
      ) {
        if (type === "text/event-stream" && allowPassThrough) return response;
        return await response.text();
      }
    `,
  );

  rule.invalid(
    "reports SSE body read when nullish coalescing puts an unknown pass flag on the left",
    `
      export async function readAfterNullishLeft(
        pass: boolean | undefined,
        t: string,
        r: Response,
      ) {
        if (pass ?? t === "text/event-stream") return r;
        return await r.text();
      }
    `,
  );

  rule.invalid(
    "reports SSE branch calling a body-reading helper inside an inline .then callback",
    `
      function read(r: Response) {
        return r.text();
      }
      export function proxyThenRead(t: string, r: Response) {
        if (t === "text/event-stream") {
          return Promise.resolve(r).then((x) => read(x));
        }
        return r.json();
      }
    `,
  );

  rule.invalid(
    "reports parser helper with an unparsed fallback return path before JSON.parse",
    `
      function maybeParse(line: string) {
        if (!line.startsWith("{")) return line;
        return JSON.parse(line) as { value?: string };
      }
      export function loadMixed(raw: string) {
        return raw
          .split("\\n")
          .map(maybeParse)
          .filter((item) => typeof item === "string" && item.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "reports .map projection returning a raw unparsed line on an NDJSON collection",
    `
      export function loadUnprovenProjection(raw: string, fallback: string) {
        return raw
          .split("\\n")
          .map((line) => JSON.parse(line) as { value?: string })
          .map((rec) => rec.value ?? fallback)
          .filter((value) => value.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "reports reassigned NDJSON let variable overwritten with a raw line",
    `
      export function loadReassigned(raw: string) {
        for (const line of raw.split("\\n")) {
          let val = (JSON.parse(line) as { value: string }).value;
          val = line;
          if (val.startsWith("data:")) return val;
        }
        return null;
      }
    `,
  );

  rule.invalid(
    "reports SSE body read when an Accept header variable is reassigned from content-type",
    `
      export async function readReassignedAccept(req: Request, res: Response) {
        let accept = req.headers.get("accept");
        accept = res.headers.get("content-type");
        if (accept?.includes("text/event-stream")) {
          return await res.text();
        }
        return "";
      }
    `,
  );

  rule.invalid(
    "reports SSE body read after conditional inner early-return guard that does not dominate",
    `
      export async function readAfterNonDominatingGuard(
        someFlag: boolean,
        type: string,
        response: Response,
      ) {
        if (someFlag) {
          if (type === "text/event-stream") return response;
        }
        return await response.text();
      }
    `,
  );

  rule.valid(
    "evaluates nested helper reachability by call site rather than declaration order and propagates predicate helpers",
    `
      export async function proxyWithNestedHelper(type: string, response: Response) {
        function asJson() {
          return response.json();
        }
        if (type === "text/event-stream") return response;
        return await asJson();
      }
      function isEventStream(ct: string) {
        return /^text\\/event-stream/i.test(ct);
      }
      export async function proxyWithPredicateHelper(ct: string, response: Response) {
        if (isEventStream(ct)) return response;
        return await response.json();
      }
      export async function proxyWithPredicateHelperConst(ct: string, response: Response) {
        const sse = isEventStream(ct);
        if (sse) return response;
        return await response.json();
      }
    `,
  );

  rule.invalid(
    "reports hoisted nested helper declared after return when called inside the SSE branch",
    `
      export async function readWithHoistedHelper(type: string, response: Response) {
        if (type === "text/event-stream") return await asText();
        return await response.json();
        function asText() {
          return response.text();
        }
      }
    `,
  );

  rule.valid(
    "allows NDJSON destructuring of parsed record, nested helper called only with parsed fields, and named parser callbacks",
    `
      function parseLine(line: string) {
        return JSON.parse(line) as { value: string };
      }
      export function loadDestructuredRecord(raw: string, keep: (x: unknown) => void) {
        for (const line of raw.split("\\n")) {
          const record = JSON.parse(line) as { value: string };
          const { value } = record;
          if (value.startsWith("data:")) keep(record);
        }
      }
      export function loadNestedHelper(raw: string) {
        function check(value: string) {
          return value.startsWith("data:");
        }
        return raw
          .split("\\n")
          .map(parseLine)
          .filter(({ value }) => check(value));
      }
      export function loadProjectedField(raw: string) {
        return raw
          .split("\\n")
          .map(parseLine)
          .map((record) => record.value)
          .filter((value) => value.startsWith("data:"));
      }
      export function loadNamedParserInLoop(raw: string) {
        for (const line of raw.split("\\n")) {
          const { value } = parseLine(line);
          if (value.startsWith("data:")) continue;
        }
      }
    `,
  );

  rule.valid(
    "does not leak Accept-header text/event-stream literals into NDJSON checks and handles destructured/split Accept headers",
    `
      export function handleAcceptAndNdjson(req: Request, raw: string) {
        const wants = req.headers.get("accept")?.includes("text/event-stream");
        return {
          wants,
          values: raw
            .split("\\n")
            .map((line) => JSON.parse(line) as { value: string })
            .filter(({ value }) => value.startsWith("data:")),
        };
      }
      export function handleDestructuredAccept(headers: { accept?: string }, raw: string) {
        const { accept } = headers;
        const parsed = JSON.parse(raw);
        if (accept?.includes("text/event-stream")) return { sse: true, parsed };
        return { sse: false, parsed };
      }
      export function handleSplitAccept(req: Request, raw: string) {
        const parsed = JSON.parse(raw);
        const acceptsSse = (req.headers.get("accept") ?? "")
          .split(",")
          .some((part) => part.trim() === "text/event-stream");
        return { acceptsSse, parsed };
      }
      export function handleConstAcceptMedia(req: Request, raw: string) {
        const media = "text/event-stream";
        const wants = req.headers.get("accept")?.includes(media);
        return {
          wants,
          values: raw
            .split("\\n")
            .map((line) => JSON.parse(line) as { value: string })
            .filter(({ value }) => value.startsWith("data:")),
        };
      }
    `,
  );

  rule.valid(
    "allows named-capture data-URI regexes with escaped MIME character classes and escaped punctuation",
    `
      export function extractNamedMime(raw: string) {
        return raw.split("\\n").map((line) => ({
          basic: /^data:(?<mime>[\\w.+-]+\\/[\\w.+-]+),(?<payload>.*)$/.exec(line)?.groups?.mime,
          escaped: /^data:(?<mime>[\\w.\\-+]+\\/[\\w.\\-+]+),(?<payload>.*)$/.exec(line)?.groups?.mime,
        }));
      }
    `,
  );

  rule.invalid(
    "reports ad-hoc SSE body read when file has only a type-only canonical SSE import",
    `
      import { type Event } from "effect/encoding/Sse";
      export function read(type: string, response: Response): Promise<string | Event> {
        if (type === "text/event-stream") return response.text();
        return response.json();
      }
    `,
  );

  rule.invalid(
    "reports ad-hoc SSE body read when namespace canonical SSE import is used only in a type annotation",
    `
      import * as Sse from "effect/encoding/Sse";
      export function read(type: string, response: Response): Promise<string | Sse.Event> {
        if (type === "text/event-stream") return response.text();
        return response.json();
      }
    `,
  );

  rule.invalid(
    "reports ad-hoc SSE body read in a sibling function unrelated to a canonical Sse.decode() consumer",
    `
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      export function ok(stream: Stream.Stream<Uint8Array>) {
        return stream.pipe(Stream.decodeText(), Stream.pipeThroughChannel(Sse.decode()));
      }
      export function bad(type: string, response: Response) {
        if (type === "text/event-stream") return response.text();
        return response.json();
      }
    `,
  );

  rule.invalid(
    "reports ad-hoc SSE consumer even when a shared dispatcher calls a canonical Sse.decode() consumer in another branch",
    `
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      function canonicalConsumer(stream: Stream.Stream<Uint8Array>) {
        return stream.pipe(Stream.decodeText(), Stream.pipeThroughChannel(Sse.decode()));
      }
      function adHocConsumer(type: string, response: Response) {
        if (type === "text/event-stream") return response.text();
        return response.json();
      }
      export function dispatch(
        useCanonical: boolean,
        stream: Stream.Stream<Uint8Array>,
        type: string,
        response: Response,
      ) {
        return useCanonical ? canonicalConsumer(stream) : adHocConsumer(type, response);
      }
    `,
  );

  rule.invalid(
    "reports ad-hoc SSE branch even when an earlier exiting branch in the same function uses Sse.decode()",
    `
      import * as Stream from "effect/Stream";
      import * as Sse from "effect/encoding/Sse";
      export function dispatchInline(
        mode: string,
        type: string,
        stream: Stream.Stream<Uint8Array>,
        response: Response,
      ) {
        if (mode === "canonical") {
          return stream.pipe(Stream.decodeText(), Stream.pipeThroughChannel(Sse.decode()));
        }
        if (type === "text/event-stream") return response.text();
        return response.json();
      }
    `,
  );

  rule.invalid(
    "reports bound method callbacks (public, #private, standalone, and const-aliased .bind)",
    `
      export class BoundPublicReader {
        parse(body: string) {
          return body.split("\\n").map(this.handle.bind(this));
        }
        handle(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        }
      }
    `,
  );

  rule.invalid(
    "reports bound #private method callbacks via this.#handle.bind(this)",
    `
      export class BoundPrivateReader {
        parse(body: string) {
          return body.split("\\n").map(this.#handle.bind(this));
        }
        #handle(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        }
      }
    `,
  );

  rule.invalid(
    "reports standalone and const-aliased .bind() callbacks",
    `
      function parseLine(line: string) {
        return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
      }
      export function decodeBound(body: string) {
        const bound = parseLine.bind(null);
        return body.split("\\n").map(bound);
      }
    `,
  );

  rule.invalid(
    "keeps static and instance class methods in separate namespaces when sharing a name",
    `
      export class DualNamespaceReader {
        static parse(line: string) {
          return line.startsWith("data: ") ? JSON.parse(line.slice(6)) : null;
        }
        static decode(body: string) {
          return body.split("\\n").map(DualNamespaceReader.parse);
        }
        parse(body: string) {
          return DualNamespaceReader.decode(body);
        }
      }
    `,
  );

  rule.valid(
    "allows named-capture data-URI MIME regexes called from line-splitting helpers",
    `
      function extractMime(value: string) {
        return /^data:(?<mime>image\\/[a-z]+)/i.exec(value)?.groups?.mime ?? null;
      }
      export function extractAllMimes(text: string) {
        return text.split("\\n").map((line) => extractMime(line));
      }
    `,
  );

  rule.invalid(
    "reports SSE regexes with named payload capture groups",
    `
      export function parseNamedSse(body: string) {
        return /^data: ?(?<payload>.*)$/m.exec(body)?.groups?.payload;
      }
    `,
  );

  rule.invalid(
    "reports mixed content-type ?? accept header fallbacks that read the body",
    `
      export async function readMixedHeader(request: Request, response: Response) {
        const type = response.headers.get("content-type") ?? request.headers.get("accept");
        if (type?.includes("text/event-stream")) {
          return await response.text();
        }
        return "";
      }
    `,
  );

  rule.valid(
    "allows pass-through proxies with JSON parsing in mutually exclusive post-return, else, negated, const, or ternary branches",
    `
      export async function proxyEarlyReturn(req: Request) {
        const response = await fetch(req);
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          return response;
        }
        return await response.json();
      }

      export async function proxyElseBranch(req: Request) {
        const response = await fetch(req);
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          return new Response(response.body, { status: response.status });
        } else {
          return await response.json();
        }
      }

      export async function proxyNegated(req: Request) {
        const response = await fetch(req);
        if (!response.headers.get("content-type")?.includes("text/event-stream")) {
          return await response.json();
        }
        return response;
      }

      export async function proxyConstGuard(req: Request) {
        const response = await fetch(req);
        const isSse = response.headers.get("content-type")?.includes("text/event-stream") ?? false;
        if (isSse) return response;
        return await response.json();
      }

      export async function proxyTernary(req: Request) {
        const response = await fetch(req);
        return response.headers.get("content-type")?.includes("text/event-stream")
          ? response
          : await response.json();
      }
    `,
  );

  rule.invalid(
    "still reports event-stream branch that reads the body even when else parses JSON",
    `
      export async function readSseInBranch(req: Request) {
        const response = await fetch(req);
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          return await response.text();
        } else {
          return await response.json();
        }
      }
    `,
  );

  rule.valid(
    "keeps independent route and custom handler callbacks isolated from each other",
    `
      interface Router {
        get: (path: string, handler: (input: string) => unknown) => Router;
      }
      declare const app: Router;
      declare function registerRoute(path: string, handler: (input: string) => unknown): void;

      app.get("/commits", (commit) => commit.split("\\n"));
      app.get("/images", (img) => img.startsWith("data:"));

      app
        .get("/chained-commits", (commit) => commit.split("\\n"))
        .get("/chained-images", (img) => img.startsWith("data:"));

      registerRoute("/custom-a", (text) => text.split("\\n"));
      registerRoute("/custom-b", (entry) => entry.startsWith("data:"));

      export function setupRoutes(router: Router) {
        router.get("/a", (commit) => commit.split("\\n"));
        router.get("/b", (entry) => entry.startsWith("data:"));
      }
    `,
  );

  rule.invalid(
    "reports disguised URI-named filter helper linked to downstream slice(5) payload extraction",
    `
      function isData(url: string) {
        return url.startsWith("data:");
      }
      export function parseWithSliceHelper(body: string) {
        return body
          .split("\\n")
          .filter(isData)
          .map((line) => JSON.parse(line.slice(5)));
      }
    `,
  );

  rule.invalid(
    "reports a helper shared between an NDJSON reader and a direct SSE splitter",
    `
      function checkPrefix(value: string) {
        return value.startsWith("data:");
      }
      export function loadNdjson(raw: string) {
        for (const line of raw.split("\\n")) {
          const rec = JSON.parse(line) as { value: string };
          if (checkPrefix(rec.value)) continue;
        }
      }
      export function parseSse(body: string) {
        return body.split("\\n").filter(checkPrefix);
      }
    `,
  );

  rule.valid(
    "allows NDJSON chain with destructured JSON-parsed callback parameters",
    `
      export function loadNdjsonDestructured(raw: string) {
        return raw
          .split("\\n")
          .map((line) => JSON.parse(line) as { value: string })
          .filter(({ value }) => value.startsWith("data:"));
      }
    `,
  );

  describe("performance scaling", () => {
    const referenceScansLinting = (
      ruleName: string,
      targetRule: typeof sseRule | typeof wallClockDurationRule,
      source: string,
    ) => {
      const cases: Array<() => unknown> = [];
      RuleTester.describe = (_name, run) => run();
      RuleTester.it = (_name, run) => cases.push(run);
      new RuleTester().run(ruleName, targetRule, {
        valid: [{ code: source, filename: "fixture.ts" }],
        invalid: [],
      });
      const before = countReferenceScans();
      for (const run of cases) run();
      return countReferenceScans() - before;
    };

    const candidateComparisonsLinting = (source: string) => {
      const cases: Array<() => unknown> = [];
      RuleTester.describe = (_name, run) => run();
      RuleTester.it = (_name, run) => cases.push(run);
      new RuleTester().run("t3code/no-adhoc-sse-or-mcp-framing", sseRule, {
        valid: [{ code: source, filename: "fixture.ts" }],
        invalid: [],
      });
      const before = countCandidateComparisons();
      for (const run of cases) run();
      return countCandidateComparisons() - before;
    };

    const generateNonSseSource = (count: number) => {
      const lines: Array<string> = [
        "declare const seed: number;",
        'const key = "metadata";',
        "const id = (x: number) => x;",
        "export function eq(x: unknown, y: unknown) { return x === y; }",
        "export function ordinary(a: string, b: string, obj: Record<string, string>, k: string) {",
        '  if (a === b || a === key) return obj[k]?.trim().toLowerCase() ?? "";',
        '  return a.startsWith("https://") ? a.slice(8) : b.split(",").join(";");',
        "}",
      ];
      for (let i = 0; i < count; i += 1) {
        lines.push(`const v${i} = id(${i === 0 ? "seed" : `v${i - 1}`});`);
        lines.push(`const eq${i} = v${i} === seed || String(v${i}) === key;`);
        lines.push(`void eq${i};`);
      }
      lines.push(`export const tail = v${count - 1};`);
      return lines.join("\n");
    };

    const generateWithSseCandidates = (count: number) =>
      [
        "export function splitUnrelated(s: string) { return s.split('\\n'); }",
        "export function checkUnrelated(url: string) { return url.startsWith('data:'); }",
        generateNonSseSource(count),
      ].join("\n");

    it("skips call-graph reference scans completely on files with no SSE candidates", () => {
      const scans = referenceScansLinting(
        "t3code/no-adhoc-sse-or-mcp-framing",
        sseRule,
        generateNonSseSource(400),
      );
      assert.strictEqual(scans, 0);
    });

    it("scales linearly with reference count when call-graph linking runs", () => {
      const half = referenceScansLinting(
        "t3code/no-adhoc-sse-or-mcp-framing",
        sseRule,
        generateWithSseCandidates(200),
      );
      const full = referenceScansLinting(
        "t3code/no-adhoc-sse-or-mcp-framing",
        sseRule,
        generateWithSseCandidates(400),
      );
      const detail = `${half} scans for 200 refs, ${full} scans for 400 refs`;
      assert.isAbove(half, 0, detail);
      // Quadratic scope.references.find grows ~4x when doubling N; indexed lookups grow ~2x.
      assert.isAtMost(full, 2.5 * half, detail);
      assert.isAtMost(full, 24 * 400, detail);
    });

    it("keeps shared utils.ts variableReference lookups linear for other rules (no-wall-clock-duration)", () => {
      const makeDateFile = (count: number) =>
        Array.from({ length: count }, (_, i) => `export const t${i} = Date.now();`).join("\n");
      const half = referenceScansLinting(
        "t3code/no-wall-clock-duration",
        wallClockDurationRule,
        makeDateFile(200),
      );
      const full = referenceScansLinting(
        "t3code/no-wall-clock-duration",
        wallClockDurationRule,
        makeDateFile(400),
      );
      const detail = `${half} scans for 200 refs, ${full} scans for 400 refs`;
      assert.isAbove(half, 0, detail);
      assert.isAtMost(full, 2.5 * half, detail);
      assert.isAtMost(full, 8 * 400, detail);
    });

    it("keeps candidate matching linear when one function has hundreds of splitters and valid URI checks", () => {
      const makeRepeatedUriFile = (count: number) => {
        const lines: Array<string> = ["export function batch(raw: string, urls: Array<string>) {"];
        for (let i = 0; i < count; i += 1) {
          lines.push(`  const a${i} = raw.split("\\n");`);
          lines.push(`  const b${i} = urls.filter((url) => url.startsWith("data:"));`);
          lines.push(`  void a${i}; void b${i};`);
        }
        lines.push("}");
        return lines.join("\n");
      };

      const half = candidateComparisonsLinting(makeRepeatedUriFile(200));
      const full = candidateComparisonsLinting(makeRepeatedUriFile(400));
      const detail = `${half} comparisons for 200 pairs, ${full} comparisons for 400 pairs`;
      assert.isAbove(half, 0, detail);
      // Quadratic candidate matching grows ~4x when doubling N; owner-indexed lookups grow ~2x.
      assert.isAtMost(full, 2.5 * half, detail);
      assert.isAtMost(full, 20 * 400, detail);
    });

    it("keeps NDJSON helper provenance checks linear for N checks and N parsed-field calls", () => {
      const makeNdjsonHelperFile = (count: number) => {
        const helperLines = ["function checkAll(value: string) {"];
        for (let i = 0; i < count; i += 1) {
          helperLines.push(`  if (value.startsWith("data:")) return ${i};`);
        }
        helperLines.push("  return -1;");
        helperLines.push("}");

        const callerLines = [
          "export function loadAll(raw: string) {",
          '  for (const line of raw.split("\\n")) {',
          "    const rec = JSON.parse(line) as { value: string };",
        ];
        for (let i = 0; i < count; i += 1) {
          callerLines.push("    checkAll(rec.value);");
        }
        callerLines.push("  }");
        callerLines.push("}");
        return [...helperLines, ...callerLines].join("\n");
      };

      const half = candidateComparisonsLinting(makeNdjsonHelperFile(200));
      const full = candidateComparisonsLinting(makeNdjsonHelperFile(400));
      const detail = `${half} comparisons for 200 checks/calls, ${full} comparisons for 400 checks/calls`;
      assert.isAbove(half, 0, detail);
      assert.isAtMost(full, 2.5 * half, detail);
    });

    it("keeps NDJSON pipelines sharing a helper linear for N checks and N pipelines", () => {
      const makeSharedNdjsonPipelineFile = (count: number) => {
        const helperLines = ["function checkAll(value: string) {"];
        for (let i = 0; i < count; i += 1) {
          helperLines.push(`  if (value.startsWith("data:")) return ${i};`);
        }
        helperLines.push("  return -1;");
        helperLines.push("}");

        const callerLines = ["export function loadAll(raw: string) {"];
        for (let i = 0; i < count; i += 1) {
          callerLines.push(
            `  const r${i} = raw.split("\\n").map((line) => JSON.parse(line) as { value: string }).filter(({ value }) => checkAll(value) >= 0); void r${i};`,
          );
        }
        callerLines.push("}");
        return [...helperLines, ...callerLines].join("\n");
      };

      const half = candidateComparisonsLinting(makeSharedNdjsonPipelineFile(200));
      const full = candidateComparisonsLinting(makeSharedNdjsonPipelineFile(400));
      const detail = `${half} comparisons for 200 checks/pipelines, ${full} comparisons for 400 checks/pipelines`;
      assert.isAbove(half, 0, detail);
      assert.isAtMost(full, 2.5 * half, detail);
    });

    it("keeps repeated predicate helper checks and caller fan-out O(N log N)", () => {
      const makePredicateFanOutFile = (count: number) => {
        const predLines = ["function isSse(ct: string, n: number) {"];
        for (let i = 0; i < count; i += 1) {
          predLines.push(`  if (n === ${i}) return ct.includes("text/event-stream");`);
        }
        predLines.push("  return false;");
        predLines.push("}");

        const callerLines: Array<string> = [];
        for (let i = 0; i < count; i += 1) {
          callerLines.push(
            `export async function proxy${i}(ct: string, res: Response) { if (isSse(ct, ${i})) return res; return await res.json(); }`,
          );
        }
        return [...predLines, ...callerLines].join("\n");
      };

      const half = candidateComparisonsLinting(makePredicateFanOutFile(200));
      const full = candidateComparisonsLinting(makePredicateFanOutFile(400));
      const detail = `${half} comparisons for 200 predicate checks/callers, ${full} comparisons for 400 predicate checks/callers`;
      assert.isAbove(half, 0, detail);
      assert.isAtMost(full, 2.6 * half, detail);
    });

    it("keeps early-return SSE guard reachability O(N log N) for N guards and N JSON reads", () => {
      const makeEarlyReturnProxyFile = (count: number) => {
        const lines: Array<string> = [
          "export async function proxyMany(responses: Array<Response>) {",
        ];
        for (let i = 0; i < count; i += 1) {
          lines.push(
            `  if (responses[${i}]!.headers.get("content-type")?.includes("text/event-stream")) return responses[${i}];`,
          );
        }
        for (let i = 0; i < count; i += 1) {
          lines.push(`  await responses[${i}]!.json();`);
        }
        lines.push("  return null;");
        lines.push("}");
        return lines.join("\n");
      };

      const half = candidateComparisonsLinting(makeEarlyReturnProxyFile(200));
      const full = candidateComparisonsLinting(makeEarlyReturnProxyFile(400));
      const detail = `${half} comparisons for 200 guards/reads, ${full} comparisons for 400 guards/reads`;
      assert.isAbove(half, 0, detail);
      // O(N log N) binary search grows ~2.2x on 2x input, well below 4x quadratic.
      assert.isAtMost(full, 2.6 * half, detail);
    });
  });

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

  describe("configured allowlist (shared with vite.config.ts)", () => {
    const allowlistOverrides = [
      {
        files: [...NO_ADHOC_SSE_OR_MCP_FRAMING_ALLOWLIST],
        rules: { "t3code/no-adhoc-sse-or-mcp-framing": "off" },
      },
    ];

    const itWithNode = createOxlintRuleHarness("t3code/no-adhoc-sse-or-mcp-framing", {
      overrides: allowlistOverrides,
    });

    it.layer(NodeServices.layer)(
      "every real allowlist entry is necessary and suppressed while non-allowlisted paths fail",
      (it) => {
        it.effect(
          "proves each real allowlist file triggers without overrides and passes with them",
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const path = yield* Path.Path;
                const repoRoot = path.join(import.meta.dirname, "..", "..");

                // Prove the canonical shared decoder needs no allowlist entry.
                const canonicalCheck = yield* rule.runFiles(
                  ["packages/shared/src/mcpResponsePayloads.ts"],
                  { cwd: repoRoot },
                );
                assert.strictEqual(
                  canonicalCheck.exitCode,
                  0,
                  `Canonical shared decoder should pass without overrides:\n${canonicalCheck.stdout}\n${canonicalCheck.stderr}`,
                );

                // Prove every real file in NO_ADHOC_SSE_OR_MCP_FRAMING_ALLOWLIST actually triggers
                // the rule without overrides (no dead allowlist entries).
                for (const entry of NO_ADHOC_SSE_OR_MCP_FRAMING_ALLOWLIST) {
                  const withoutOverride = yield* rule.runFiles([entry], { cwd: repoRoot });
                  assert.notStrictEqual(
                    withoutOverride.exitCode,
                    0,
                    `Dead allowlist entry "${entry}": passed even without override.`,
                  );
                  assert.match(
                    `${withoutOverride.stdout}\n${withoutOverride.stderr}`,
                    /t3code\(no-adhoc-sse-or-mcp-framing\)/,
                  );
                }

                // Mirror the allowlisted real files into a temp root beside the generated
                // config (never writing temp config into the checkout), and prove the real
                // override list suppresses every allowlisted path on the current platform
                // while still reporting a non-allowlisted violating file.
                const tempDir = yield* fs.realPath(
                  yield* fs.makeTempDirectoryScoped({ prefix: "t3code-sse-allowlist-" }),
                );
                const mirroredEntries: Array<string> = [];
                for (const entry of NO_ADHOC_SSE_OR_MCP_FRAMING_ALLOWLIST) {
                  const osRelative = path.join(...entry.split("/"));
                  const sourceText = yield* fs.readFileString(path.join(repoRoot, osRelative));
                  const targetPath = path.join(tempDir, osRelative);
                  yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
                  yield* fs.writeFileString(targetPath, sourceText);
                  mirroredEntries.push(osRelative);
                }

                const withOverride = yield* itWithNode.runFiles(mirroredEntries, {
                  cwd: tempDir,
                  configDir: tempDir,
                });
                assert.strictEqual(
                  withOverride.exitCode,
                  0,
                  `Allowlist override failed:\n${withOverride.stdout}\n${withOverride.stderr}`,
                );

                const violatingSource =
                  'export const parse = (body: string) => body.split("\\n").filter((line) => line.startsWith("data:"));\n';
                const disallowed = path.join("packages", "shared", "src", "unauthorizedSse.ts");
                const disallowedPath = path.join(tempDir, disallowed);
                yield* fs.makeDirectory(path.dirname(disallowedPath), { recursive: true });
                yield* fs.writeFileString(disallowedPath, violatingSource);

                const disallowedResult = yield* itWithNode.runFiles([disallowed], {
                  cwd: tempDir,
                  configDir: tempDir,
                });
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
});
