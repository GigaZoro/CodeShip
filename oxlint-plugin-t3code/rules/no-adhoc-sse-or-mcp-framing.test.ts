import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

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
});
